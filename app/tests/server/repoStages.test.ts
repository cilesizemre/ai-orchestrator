import { once } from 'node:events';
import type { Server } from 'node:http';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliRoutesContext } from '../../server/cli/context.js';
import type { ImplRunner } from '../../server/cli/implRunner.js';
import { registerStageRoutes } from '../../server/cli/stageRoutes.js';
import type { PrunePreview } from '../../shared/repoStages.js';
import { knownRepoIn } from '../fixtures/knownRepos.js';

const REPO = '/work/repo & more';
const STAGES_REPO = { path: REPO, name: 'repo & more', branch: 'main', dirty: 0, root: '/work' };
const STAGE = 'st-ready';
const LOCK = { held: true, stale: false, path: '/git/ai-impl.lock', owner: { pid: 45, command: 'run', stage: STAGE, host: 'host' } };
const STAGE_STATUS = {
  repo: REPO, stage_id: STAGE, final_status: 'kept', reason: 'workspace_kept', updated_at: '2026-01-01T01:00:00Z',
  running: false, workspace_kept: true, workspace_state: 'kept', unfinished_publish: true,
  next_action: 'impl workspace st-ready recover',
};
const LIST = { schema: 1, repo: REPO, count: 1, total_kb: 64, leftover_refs: 3, stages: [{ ...STAGE_STATUS, size_kb: 64 }] };
const STATUS = { schema: 1, repo: REPO, lock: LOCK, stages: [STAGE_STATUS] };
const ok = (stdout: string) => ({ code: 0, stdout, stderr: '', error: null });
const result = (stage: string) => ok(`repo: ${REPO}\nwould remove: ${stage} (4K)\nkept: st-ready (kept workspace: kept)\nwould free: 4K (4096 bytes)\n`);

describe('repo stages CLI routes', () => {
  const runImpl = vi.fn<ImplRunner>();
  let server: Server;
  let port: number;

  beforeEach(async () => {
    runImpl.mockReset();
    const context: CliRoutesContext = {
      runImpl, runAi: vi.fn(), listRepos: async () => [STAGES_REPO], findRepo: async (repoPath) => knownRepoIn([STAGES_REPO], repoPath),
      readSettings: vi.fn(), firstLaunch: false, getBaseEnv: () => ({}), getPath: async () => '/usr/bin:/bin', getPort: () => port,
    };
    const app = express();
    app.use(express.json());
    registerStageRoutes(app, context);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No HTTP port');
    port = address.port;
  });

  afterEach(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });

  const url = (action: string) => `http://127.0.0.1:${port}/api/cli/${action}`;
  const read = (action: string, query: Record<string, string> = {}) => fetch(`${url(action)}?${new URLSearchParams({ repo: REPO, ...query })}`);
  const prune = (body: Record<string, unknown>, headers = {}) => fetch(url('prune'), {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ repo: REPO, ...body }),
  });

  it('parses CLI stage, lock and selected status JSON without changing their fields', async () => {
    runImpl.mockResolvedValueOnce(ok(JSON.stringify(LIST))).mockResolvedValue(ok(JSON.stringify(STATUS)));
    const list = await read('stages');
    const repoStatus = await read('status');
    const selected = await read('status', { stageId: STAGE });
    expect(await list.json()).toEqual(LIST);
    expect(await repoStatus.json()).toEqual(STATUS);
    expect(await selected.json()).toEqual(STATUS);
    expect(runImpl.mock.calls).toEqual([
      [['stages', '--repo', REPO, '--json']],
      [['status', '--repo', REPO, '--json']],
      [['status', STAGE, '--repo', REPO, '--json']],
    ]);
  });

  it('rejects undiscovered repo paths, invalid stage IDs, invalid durations and foreign origins', async () => {
    expect((await read('stages', { repo: `${REPO}/.` })).status).toBe(404);
    for (const stageId of ['../st-ready', 'st-ready\n', '--help', '']) {
      expect((await read('status', { stageId })).status).toBe(400);
    }
    for (const days of [0, -1, 1.1, 3651, '30']) {
      expect((await prune({ days })).status).toBe(400);
    }
    expect((await prune({ days: 30 }, { Origin: 'https://example.test' })).status).toBe(403);
    expect((await prune({ days: 30, confirmed: true })).status).toBe(400);
    expect(runImpl).not.toHaveBeenCalled();
  });

  it('reports command failures and rejects malformed success output', async () => {
    runImpl.mockResolvedValueOnce({ code: 9, stdout: 'other output', stderr: 'line\n'.repeat(12) + 'last stderr line', error: null })
      .mockResolvedValueOnce(ok('{"schema":1}'))
      .mockResolvedValueOnce({ code: 7, stdout: 'could not take lock', stderr: '', error: null })
      .mockResolvedValueOnce(ok('unrecognized prune output'));
    const stageList = await read('stages');
    expect(stageList.status).toBe(502);
    expect(await stageList.json()).toEqual({ code: 9, error: 'line\n'.repeat(11) + 'last stderr line' });
    const status = await read('status');
    expect(status.status).toBe(502);
    expect(await status.json()).toEqual({ error: 'impl status returned invalid JSON.' });
    const dryRunFailure = await prune({ days: 30 });
    expect(dryRunFailure.status).toBe(502);
    expect(await dryRunFailure.json()).toEqual({ code: 7, error: 'could not take lock' });
    const unrecognized = await prune({ days: 30 });
    expect(unrecognized.status).toBe(502);
    expect(await unrecognized.json()).toEqual({ error: 'impl prune returned an invalid preview.' });
  });

  it('rechecks the dry run and requires a fresh confirmation when candidates change', async () => {
    const output = 'removed: st-other (4K)\nfreed: 4K (4096 bytes)\n';
    runImpl.mockResolvedValueOnce(result('st-old')).mockResolvedValueOnce(result('st-other'))
      .mockResolvedValueOnce(result('st-other')).mockResolvedValueOnce(ok(output));
    const previewResponse = await prune({ days: 30 });
    expect(previewResponse.status).toBe(200);
    const preview = await previewResponse.json() as PrunePreview;
    expect(preview).toMatchObject({ candidates: [{ stage_id: 'st-old', size: '4K' }], total: '4K', bytes: 4096 });
    const stale = await prune({ days: 30, confirmed: true, token: preview.token });
    expect(stale.status).toBe(409);
    const replacement = (await stale.json() as { preview: PrunePreview }).preview;
    expect(replacement.candidates).toEqual([{ stage_id: 'st-other', size: '4K' }]);
    expect(runImpl).toHaveBeenCalledTimes(2);
    const confirmed = await prune({ days: 30, confirmed: true, token: replacement.token, refs: true });
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toEqual({ stdout: output, stderr: '' });
    const args = ['prune', '--older-than', '30d', '--repo', REPO];
    expect(runImpl.mock.calls).toEqual([
      [[...args, '--dry-run'], { timeoutMs: 120_000 }],
      [[...args, '--dry-run'], { timeoutMs: 120_000 }],
      [[...args, '--dry-run'], { timeoutMs: 120_000 }],
      [args, { timeoutMs: 120_000 }],
    ]);
  });

  it('keeps partial CLI output when confirmed prune fails', async () => {
    runImpl.mockResolvedValueOnce(result('st-old')).mockResolvedValueOnce(result('st-old')).mockResolvedValueOnce({
      code: 2, stdout: 'removed: st-old (4K)\n', stderr: 'could not remove another stage', error: null,
    });
    const { token } = await (await prune({ days: 30 })).json() as PrunePreview;
    const response = await prune({ days: 30, confirmed: true, token });
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ code: 2, error: 'could not remove another stage', stdout: 'removed: st-old (4K)\n', stderr: 'could not remove another stage' });
  });
});
