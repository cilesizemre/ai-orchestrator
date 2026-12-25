import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { CliRoutesContext } from '../../server/cli/context.js';
import { registerUsageRoutes } from '../../server/cli/usageRoutes.js';
import { cliUsageFixture, usageRepo, usageSince } from '../fixtures/cliUsage.js';
import { knownRepoIn } from '../fixtures/knownRepos.js';

const app = express();
const server = createServer(app);
const runImpl = vi.fn<CliRoutesContext['runImpl']>();
const listRepos = vi.fn(async () => [usageRepo]);
const port = () => (server.address() as AddressInfo).port;

registerUsageRoutes(app, {
  runImpl,
  runAi: vi.fn(),
  listRepos,
  findRepo: async (repoPath) => knownRepoIn([usageRepo], repoPath),
  readSettings: vi.fn(),
  firstLaunch: false,
  getBaseEnv: () => ({}),
  getPath: async () => '',
  getPort: port,
});

beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
});

beforeEach(() => {
  runImpl.mockReset();
  listRepos.mockClear();
});

afterAll(async () => {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
});

function fetchUsage(query: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${port()}/api/cli/usage?${query}`);
}

function success(payload: unknown) {
  return { code: 0, stdout: JSON.stringify(payload), stderr: '', error: null };
}

it('runs the all-repository usage report and forwards its historical fields', async () => {
  runImpl.mockResolvedValue(success({
    ...cliUsageFixture,
    live: [{ backend: 'agy', text: 'Quota text', observed_at: '2026-03-04T12:00:00Z' }],
  }));

  const response = await fetchUsage(`since=${usageSince}`);
  expect(response.status).toBe(200);
  expect(runImpl).toHaveBeenCalledWith(
    ['usage', '--all', '--since', usageSince, '--json'],
    { timeoutMs: 30_000 },
  );
  expect(listRepos).not.toHaveBeenCalled();
  expect(await response.json()).toEqual(cliUsageFixture);
});

it('forwards the incomplete token count indicator', async () => {
  const report = { ...cliUsageFixture, backends: [{ ...cliUsageFixture.backends[0], tokens_complete: false }] };
  runImpl.mockResolvedValue(success(report));

  const response = await fetchUsage(`since=${usageSince}`);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(report);
});

it('passes a discovered repository path as one argument and accepts a real leap day', async () => {
  const since = '2024-02-29';
  const report = { ...cliUsageFixture, repo: usageRepo.path, since };
  runImpl.mockResolvedValue(success(report));

  const response = await fetchUsage(new URLSearchParams({ since, repo: usageRepo.path }).toString());
  expect(response.status).toBe(200);
  expect(runImpl).toHaveBeenCalledWith(
    ['usage', '--repo', usageRepo.path, '--include-worktrees', '--since', since, '--json'],
    { timeoutMs: 30_000 },
  );
  expect(listRepos).not.toHaveBeenCalled();
  expect(await response.json()).toEqual(report);
});

it('rejects missing, malformed, or impossible dates and unrecognized repository paths before invoking impl', async () => {
  for (const query of [
    '',
    'since=2026-2-25',
    'since=2026-02-29',
    'since=2026-02-25&since=2026-02-26',
  ]) {
    const response = await fetchUsage(query);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Choose a valid start date in YYYY-MM-DD format.' });
  }
  for (const repoQuery of ['repo=', 'repo=/fixture/unknown', 'repo=one&repo=two']) {
    const response = await fetchUsage(`since=${usageSince}&${repoQuery}`);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Choose a discovered repository.' });
  }
  expect(runImpl).not.toHaveBeenCalled();
});

it('returns the impl exit code and last stderr lines on command failure', async () => {
  const lines = Array.from({ length: 14 }, (_, index) => `stderr line ${index + 1}`);
  runImpl.mockResolvedValue({
    code: 2,
    stdout: 'partial stdout',
    stderr: `${lines.join('\n')}\n`,
    error: null,
  });

  const response = await fetchUsage(`since=${usageSince}`);
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({ code: 2, error: lines.slice(-12).join('\n') });
});

it('rejects invalid JSON, report scope, schema, tokens, and billing basis', async () => {
  const brokenTokens = [{
    ...cliUsageFixture.backends[0],
    tokens: { in: 'seven' },
  }];
  for (const reply of [
    { ...success(null), stdout: '{' },
    success({ ...cliUsageFixture, since: '2024-02-29' }),
    success({ ...cliUsageFixture, schema: 2 }),
    success({ ...cliUsageFixture, backends: brokenTokens }),
    success({ ...cliUsageFixture, backends: [{ ...cliUsageFixture.backends[0], tokens_complete: 'false' }] }),
    success({ ...cliUsageFixture, totals: [{ basis: 'unknown', usd: 0, complete: true }] }),
  ]) {
    runImpl.mockResolvedValueOnce(reply);
    const response = await fetchUsage(`since=${usageSince}`);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'impl returned an invalid usage report.' });
  }
  expect(runImpl).toHaveBeenCalledTimes(6);
});
