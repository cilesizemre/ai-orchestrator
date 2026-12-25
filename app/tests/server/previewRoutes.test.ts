import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliRoutesContext } from '../../server/cli/context.js';
import { createAiRunner } from '../../server/cli/implRunner.js';
import { registerPreviewRoutes } from '../../server/cli/previewRoutes.js';
import { knownRepoIn } from '../fixtures/knownRepos.js';
import { defaultSettings } from '../../server/settings/settingsStore.js';
import { cliTeamArgs } from '../../shared/catalog.js';
import type { RepoInfo, Subscription, Team } from '../../shared/types.js';

const repo: RepoInfo = { path: '/tmp/discovered repo', root: '/tmp', name: 'Example', branch: 'main', dirty: 0 };
const team: Team = {
  coordinator: { backend: 'codex', model: 'astra', effort: 'medium', mode: 'default' },
  implementers: [{ backend: 'opencode', maxEffort: 'high', allowFixed: true }, { backend: 'agy', maxEffort: null }],
};
const plan = {
  schema: 1,
  dry_run: true,
  coordinator: 'codex',
  model_alias: 'astra',
  effort: 'medium',
  mode: 'default',
  chain: ['opencode', 'agy'],
  limits: ['opencode:high+fixed'],
  warnings: ['Codex CLI not found on PATH (the launch would fail)'],
  routes: [{ backend: 'opencode', transport: 'impl' }, { backend: 'agy', transport: 'impl' }],
  command: ['mock-coordinator', 'private argument'],
  exports: { AUTH_TOKEN: 'private export' },
  files: [{ path: '/tmp/private', content: 'private file' }],
};
const namedTeam: Team = {
  coordinator: { backend: 'codex', subscriptionId: 'chatgpt-work', model: 'sol', effort: 'high', mode: 'auto' },
  implementers: [
    { backend: 'deepseek', subscriptionId: 'deepseek-work', maxEffort: 'high', allowFixed: true },
    { backend: 'deepseek', subscriptionId: 'deepseek-personal', maxEffort: 'medium' },
  ],
};
const namedPlan = {
  ...plan, coordinator: 'codex', coordinator_subscription_id: 'chatgpt-work', model_alias: 'sol', effort: 'high', mode: 'auto',
  chain: ['deepseek'], limits: [],
  implementer_routes: [
    { backend: 'deepseek', subscriptionId: 'deepseek-work', maxEffort: 'high', allowFixed: true },
    { backend: 'deepseek', subscriptionId: 'deepseek-personal', maxEffort: 'medium', allowFixed: false },
  ],
  routes: [
    { backend: 'deepseek', transport: 'impl rounds.', subscriptionId: 'deepseek-work', accountName: 'Work' },
    { backend: 'deepseek', transport: 'impl rounds.', subscriptionId: 'deepseek-personal', accountName: 'Personal' },
  ],
};

function namedSubscription(id: string, backend: Subscription['backend']): Subscription {
  return {
    id, backend, name: id, enabled: true, isDefault: false, showQuota: false, configDir: null, preLaunchCommand: null,
    env: { PRIVATE_TOKEN: 'private settings value' }, models: null,
  };
}

const namedSubscriptions = [
  namedSubscription('chatgpt-work', 'codex'),
  namedSubscription('deepseek-work', 'deepseek'),
  namedSubscription('deepseek-personal', 'deepseek'),
];

function success(value: object = plan) {
  return { code: 0, stdout: JSON.stringify(value), stderr: '', error: null };
}

function missing(option: 'coordinator' | 'implementor') {
  return { code: 2, stdout: '', stderr: `ai: --${option} is required (valid: codex, agy)\nRun 'ai --help' for usage.\n`, error: null };
}

describe('launcher CLI routes', () => {
  const runAi = vi.fn<CliRoutesContext['runAi']>();
  const runImpl = vi.fn<CliRoutesContext['runImpl']>();
  const readSettings = vi.fn<CliRoutesContext['readSettings']>();
  let server: Server;
  let base: string;
  let discoveredRepo: RepoInfo;
  let canonicalDataDir: string | undefined;

  beforeEach(async () => {
    runAi.mockReset();
    runImpl.mockReset();
    readSettings.mockReset().mockRejectedValue(new Error('Unexpected settings read'));
    discoveredRepo = repo;
    canonicalDataDir = '/fixture/store';
    const app = express();
    app.use(express.json());
    registerPreviewRoutes(app, {
      runAi, runImpl, listRepos: async () => [discoveredRepo], findRepo: async (repoPath) => knownRepoIn([discoveredRepo], repoPath), firstLaunch: false,
      get canonicalDataDir() { return canonicalDataDir; },
      readSettings,
      getPort: () => {
        const address = server.address();
        return address !== null && typeof address === 'object' ? address.port : 0;
      },
      getPath: async () => '/usr/bin', getBaseEnv: () => ({}),
    });
    server = createServer(app).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (typeof address !== 'object' || address === null) throw new Error('Missing test server address');
    base = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });

  const defaults = (query: Record<string, string> = {}) => fetch(`${base}/api/cli/profiles?${new URLSearchParams({ repo: repo.path, ...query })}`);
  const profileNames = (repoPath = repo.path) => fetch(`${base}/api/cli/profile-names?${new URLSearchParams({ repo: repoPath })}`);
  const preview = (body: unknown = { repo: repo.path, team }, origin = base) => fetch(`${base}/api/cli/launch-preview`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body),
  });

  it('lists CLI names from the validated repo and returns only unique names the desktop can resolve', async () => {
    const limit = 'a'.repeat(200);
    runAi.mockResolvedValueOnce(success({
      schema: 1,
      names: ['Fast Review', limit, 'a'.repeat(201), 'équipe', 'Fast Review'],
      exports: { AUTH_TOKEN: 'private export' },
    }));
    const response = await profileNames();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ names: ['Fast Review', limit, 'équipe'] });
    expect(runAi).toHaveBeenCalledExactlyOnceWith(['--list-profiles', '--json'], { timeoutMs: 30000, cwd: repo.path });
  });

  it('rejects undiscovered repositories and invalid profile list output', async () => {
    expect((await profileNames('/tmp/unregistered')).status).toBe(400);
    expect(runAi).not.toHaveBeenCalled();

    runAi.mockResolvedValueOnce(success({ schema: 1, names: ['valid', 'bad\nname'] }));
    const response = await profileNames();
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'The ai launcher returned an invalid profile list. Check your ai installation.' });
  });

  it('reports old launchers and other discovery failures without echoing CLI output', async () => {
    runAi.mockResolvedValueOnce({ code: 2, stdout: 'private stdout', stderr: 'ai: unknown option: --list-profiles\nprivate stderr', error: null });
    const unsupported = await profileNames();
    expect(unsupported.status).toBe(502);
    expect(await unsupported.json()).toEqual({ error: 'This ai launcher cannot list profiles. Update ai to use CLI profiles here.' });

    runAi.mockResolvedValueOnce({ code: 2, stdout: 'private stdout', stderr: 'private stderr', error: 'private error' });
    const failed = await profileNames();
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ error: 'Could not list CLI profiles. Check your ai launcher and its profiles file.' });
  });

  it('uses CLI sources for named and repo values while adding only the missing coordinator', async () => {
    runAi.mockResolvedValueOnce(missing('coordinator')).mockResolvedValueOnce(success({ ...plan, sources: {
      coordinator: 'flag', implementor: 'repo profile', coordinator_model: 'named profile',
      coordinator_effort: 'default', coordinator_mode: 'repo profile',
    } }));
    const response = await defaults({ profile: 'Cheap run', coordinator: 'codex' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ coordinatorBackend: 'codex', implementers: team.implementers, model: 'astra', mode: 'default' });
    expect(runAi.mock.calls).toEqual([
      [['--dry-run', '--json', '--profile', 'Cheap run'], { timeoutMs: 30000, cwd: repo.path }],
      [['--dry-run', '--json', '--profile', 'Cheap run', '--coordinator', 'codex'], { timeoutMs: 30000, cwd: repo.path }],
    ]);
  });

  it('discovers coordinator defaults with a probe-only implementer and never returns either fallback as a profile value', async () => {
    runAi.mockResolvedValueOnce(missing('coordinator')).mockResolvedValueOnce(missing('implementor'))
      .mockResolvedValueOnce(success({ ...plan, chain: ['opencode'], sources: {
        coordinator: 'flag', implementor: 'flag', coordinator_model: 'repo profile', coordinator_effort: 'repo profile',
      } }));
    const response = await defaults();
    expect(await response.json()).toEqual({ coordinatorBackend: 'codex', model: 'astra', effort: 'medium' });
    expect(runAi.mock.lastCall?.[0]).toEqual(['--dry-run', '--json', '--coordinator', 'codex', '--implementor', 'opencode']);
  });

  it('previews the effective team in the repo and returns only routes and warnings', async () => {
    runAi.mockResolvedValueOnce(success());
    const response = await preview({ repo: repo.path, team, profile: 'Cheap run' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ warnings: plan.warnings, routes: plan.routes });
    expect(runImpl).not.toHaveBeenCalled();
    expect(runAi.mock.calls).toEqual([[['--dry-run', '--json', '--profile', 'Cheap run', '--coordinator', 'codex',
      '--implementor', 'opencode:high+fixed,agy', '--coordinator-model', 'astra', '--coordinator-effort', 'medium',
      '--coordinator-mode', 'default'], { timeoutMs: 30000, cwd: repo.path }]]);
  });

  it('reads named coordinator and ordered implementer accounts from CLI profile defaults', async () => {
    runAi.mockResolvedValueOnce(success({ ...namedPlan, sources: {
      coordinator: 'named profile', coordinator_subscription: 'named profile', implementor: 'repo profile',
    } }));
    const response = await defaults({ profile: 'Work then Personal' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      coordinatorBackend: 'codex', coordinator: 'codex', coordinatorSubscriptionId: 'chatgpt-work',
      implementers: namedTeam.implementers,
    });
  });

  it('previews two accounts of one provider in order and returns only their safe identities', async () => {
    readSettings.mockResolvedValueOnce({ ...defaultSettings(), subscriptions: namedSubscriptions });
    runAi.mockResolvedValueOnce(success(namedPlan));
    const response = await preview({ repo: repo.path, team: namedTeam });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      warnings: namedPlan.warnings, routes: namedPlan.routes,
      command: 'AI_ORCHESTRATOR_DATA_DIR=/fixture/store ai --coordinator codex --coordinator-subscription chatgpt-work '
        + '--implementor deepseek@deepseek-work:high+fixed,deepseek@deepseek-personal:medium --coordinator-model sol '
        + '--coordinator-effort high --coordinator-mode auto',
    });
    const args = runAi.mock.lastCall?.[0] ?? [];
    expect(args[args.indexOf('--coordinator-subscription') + 1]).toBe('chatgpt-work');
    expect(args[args.indexOf('--implementor') + 1]).toBe('deepseek@deepseek-work:high+fixed,deepseek@deepseek-personal:medium');
    expect(args).not.toContain('private settings value');
  });

  it('pins a coordinator account inherited from the CLI profile', async () => {
    runAi.mockResolvedValueOnce(success({ ...plan, coordinator_subscription_id: 'chatgpt-work' }));
    const response = await preview({ repo: repo.path, team, profile: 'Team account' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      command: expect.stringContaining("AI_ORCHESTRATOR_DATA_DIR=/fixture/store ai --profile 'Team account' --coordinator codex --coordinator-subscription chatgpt-work"),
    });
  });

  it('withholds a named command when a canonical settings directory is unavailable', async () => {
    canonicalDataDir = undefined;
    readSettings.mockResolvedValueOnce({ ...defaultSettings(), subscriptions: namedSubscriptions });
    runAi.mockResolvedValueOnce(success(namedPlan));
    const response = await preview({ repo: repo.path, team: namedTeam });
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'The desktop account settings directory is unavailable.' });
  });

  it('selects the same account store when a real preview command is pasted into a shell', async () => {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-terminal-store-'));
    try {
      const root = await fs.realpath(temp);
      const home = path.join(root, 'home');
      const defaultDataDir = path.join(home, 'Library', 'Application Support', 'ai-orchestrator');
      canonicalDataDir = path.join(root, "team's data $(printf swapped) & [work]");
      const customSubs = namedSubscriptions.map((sub) => sub.id === 'deepseek-work' ? { ...sub, name: 'Custom Work' } : sub);
      const defaultSubs = namedSubscriptions.map((sub) => sub.id === 'deepseek-work' ? { ...sub, name: 'Default Work' } : sub);
      for (const [dir, subscriptions] of [[canonicalDataDir, customSubs], [defaultDataDir, defaultSubs]] as const) {
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify({ subscriptions }), { mode: 0o600 });
      }
      discoveredRepo = { ...repo, path: root, root };
      readSettings.mockResolvedValueOnce({ ...defaultSettings(), subscriptions: customSubs });
      const aiHome = path.resolve(import.meta.dirname, '../../..');
      const toolPath = path.join(aiHome, 'bin') + path.delimiter + (process.env.PATH ?? '');
      const env = { HOME: home, PATH: toolPath };
      runAi.mockImplementationOnce(createAiRunner({
        aiHome, stateRoot: path.join(root, 'state'), dataDir: canonicalDataDir,
        getPath: async () => toolPath, getBaseEnv: () => env,
      }));

      const response = await preview({ repo: root, team: namedTeam, dataDir: defaultDataDir });
      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.routes[0].accountName).toBe('Custom Work');
      expect(result.command).not.toContain('private settings value');

      const exec = promisify(execFile);
      const runOptions = { cwd: root, env, timeout: 10_000 };
      const unpinned = await exec(path.join(aiHome, 'bin', 'ai'), ['--dry-run', '--json', ...cliTeamArgs(namedTeam)], runOptions);
      expect(JSON.parse(unpinned.stdout).routes[0].accountName).toBe('Default Work');
      const pinned = await exec('/bin/sh', ['-c', result.command + ' --dry-run --json'], runOptions);
      expect(JSON.parse(pinned.stdout).routes).toEqual(result.routes);
    } finally {
      await fs.rm(temp, { recursive: true, force: true });
    }
  }, 15_000);

  it('rejects absent, disabled, or wrong-provider account selections before calling the CLI', async () => {
    for (const [subscriptions, message] of [
      [namedSubscriptions.slice(0, 2), 'missing'],
      [namedSubscriptions.map((sub) => sub.id === 'deepseek-personal' ? { ...sub, enabled: false } : sub), 'disabled'],
      [namedSubscriptions.map((sub): Subscription => sub.id === 'deepseek-personal' ? { ...sub, backend: 'codex' } : sub), 'does not use deepseek'],
    ] as const) {
      readSettings.mockResolvedValueOnce({ ...defaultSettings(), subscriptions });
      const response = await preview({ repo: repo.path, team: namedTeam });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: expect.stringContaining(message) });
    }
    expect(runAi).not.toHaveBeenCalled();
  });

  it('does not show a legacy projection as a successful named preview', async () => {
    readSettings.mockResolvedValue({ ...defaultSettings(), subscriptions: namedSubscriptions });
    runAi.mockResolvedValueOnce(success(plan));
    runAi.mockResolvedValueOnce(success({ ...namedPlan, implementer_routes: [...namedPlan.implementer_routes].reverse() }));
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await preview({ repo: repo.path, team: namedTeam });
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({ error: expect.stringContaining('did not confirm the selected accounts') });
    }
  });

  it('does not fall back to the legacy chain if the new profile route payload is invalid', async () => {
    runAi.mockResolvedValueOnce(success({
      ...namedPlan, implementer_routes: [{ ...namedPlan.implementer_routes[0], env: { TOKEN: 'private route value' } }],
      sources: { implementor: 'named profile' },
    }));
    const response = await defaults({ profile: 'Named' });
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'The ai launcher returned an invalid profile preview. Check your ai installation.' });
  });

  it('marks invalid named account defaults without exposing launcher details', async () => {
    runAi.mockResolvedValueOnce({
      code: 2, stdout: 'private stdout', stderr: [
        'subscriptions: subscription removed was not found',
        'ai: /fixture/private/profiles.json: bad value: repo "/tmp/discovered repo", key implementor, value "deepseek@removed,opencode": cannot select deepseek@removed',
      ].join('\n'), error: null,
    });
    const response = await defaults();
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({
      code: 2, profileBlocked: true,
      error: 'A CLI profile account is unavailable. Check its configured subscriptions and models.',
    });
  });

  it('rejects undiscovered repos and malformed profile or team input before running ai', async () => {
    expect((await defaults({ repo: '/tmp/unregistered' })).status).toBe(400);
    expect((await defaults({ profile: 'line\nbreak' })).status).toBe(400);
    expect((await preview({ repo: '/tmp/unregistered', team })).status).toBe(400);
    expect((await preview({ repo: repo.path, team: { ...team, implementers: [{ backend: 'agy', maxEffort: 'high', allowFixed: 'true' }] } })).status).toBe(400);
    expect(runAi).not.toHaveBeenCalled();
  });

  it('refuses cross-origin previews before running the launcher', async () => {
    const response = await preview(undefined, 'https://example.invalid');
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'Forbidden origin.' });
    expect(runAi).not.toHaveBeenCalled();
  });

  it('reports unsuccessful CLI runs without retrying unrelated failures or returning plan stdout', async () => {
    runAi.mockResolvedValueOnce({ code: 2, stdout: JSON.stringify(plan), stderr: 'ai: unknown profile: Missing', error: null });
    const profileError = await defaults({ profile: 'Missing' });
    expect(profileError.status).toBe(502);
    expect(await profileError.json()).toEqual({ code: 2, error: 'ai: unknown profile: Missing' });
    runAi.mockResolvedValueOnce({ code: 3, stdout: JSON.stringify(plan), stderr: '', error: null });
    const failedPreview = await preview();
    expect(failedPreview.status).toBe(502);
    expect(await failedPreview.json()).toEqual({ code: 3, error: 'CLI command failed.' });
    expect(runAi).toHaveBeenCalledTimes(2);
  });
});
