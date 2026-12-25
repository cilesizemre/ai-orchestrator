import fs from 'node:fs/promises';
import type { Server } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveCodexBinary } from '../../server/acp/codexRuntime.js';
import type { CliRoutesContext } from '../../server/cli/context.js';
import type { ImplRunner } from '../../server/cli/implRunner.js';
import { registerSetupRoutes } from '../../server/cli/setupRoutes.js';
import { knownRepoIn } from '../fixtures/knownRepos.js';
import { createSettingsStore } from '../../server/settings/settingsStore.js';
import { ACTIVE_BACKENDS, defaultNotificationSettings, type RepoInfo, type Settings, type Subscription, type Team } from '../../shared/types.js';

vi.mock('../../server/acp/codexRuntime.js', () => ({ resolveCodexBinary: vi.fn() }));

const REPO = '/fixture/personal repo';
const OTHER_REPO = '/fixture/another';
const CHECK = '/api/cli/setup/check';
const CAPABILITY = { code: 0, stdout: '{"schema":1,"implementerRoutes":1}\n', stderr: '', error: null };
const TEAM: Team = {
  coordinator: { backend: 'codex', model: 'sol', effort: 'high', mode: 'auto', subscriptionId: 'codex-work' },
  implementers: [{ backend: 'opencode', maxEffort: 'high', allowFixed: true }, { backend: 'deepseek', maxEffort: null }],
};

const REPO_LINES = [
  `repo: ${REPO} (allowed by root /fixture)`,
  'commit: a1b2c3d',
  'chain: opencode,deepseek',
  'limits: opencode:high+fixed',
  'jq: /test/bin/jq',
  'rules: /test/ai-orchestrator/skill/ai-impl/SKILL.md',
  'child rules: /test/ai-orchestrator/config/child-rules.md',
  'python: /test/bin/python3 (3.13.1)',
  'state: /fixture/state',
  'volume: not the repo\'s volume (copy fallback: slower, uses disk)',
];
const TRANSPORT = 'impl rounds. Private workspace, round patches, quota fallback, model check when reported.';
const BACKEND_LINES = [
  '== opencode ==',
  'opencode: /test/bin/opencode',
  'go credentials: missing (run: opencode auth login)',
  'readiness: not ready: credentials missing (exit 4)',
  `transport: ${TRANSPORT}`,
  '== deepseek ==',
  'deepseek: /test/bin/deepseek',
  'readiness: ready',
  `transport: ${TRANSPORT}`,
  '== routes ==',
  'usable: deepseek',
];

function subscription(id: string, backend: Subscription['backend'], env: Subscription['env']): Subscription {
  return { id, name: id, backend, enabled: true, isDefault: true, configDir: null, preLaunchCommand: null, env, models: null, showQuota: true };
}

function repoInfo(path: string): RepoInfo {
  return { path, name: path, branch: 'main', dirty: 0, root: '/fixture' };
}

describe('setup check routes', () => {
  const runImpl = vi.fn<ImplRunner>();
  let settings: Settings;
  let baseEnv: NodeJS.ProcessEnv;
  let repos: RepoInfo[];
  let server: Server;
  let port: number;

  beforeEach(async () => {
    runImpl.mockReset().mockResolvedValue({ code: 0, stdout: REPO_LINES.join('\n'), stderr: '', error: null });
    vi.mocked(resolveCodexBinary).mockReset().mockImplementation(() => { throw new Error('Bundled Codex unavailable'); });
    repos = [repoInfo(OTHER_REPO), repoInfo(REPO)];
    baseEnv = { HOME: '/fixture/home', PATH: '/inherited/path', OPENAI_API_KEY: 'outer-secret', AI_COORDINATOR: 'agy' };
    settings = {
      lastTeam: null,
      lastRepo: REPO,
      teamPickerFolded: false,
      theme: 'dark',
      permissionRules: [],
      leftPanelWidth: 260,
      rightPanelWidth: 340,
      sessionActionPrefs: {},
      doneGroupFolded: {},
      notifications: defaultNotificationSettings(),
      subscriptions: [
        subscription('codex-work', 'codex', { TOOL_PROFILE: 'work' }),
        { ...subscription('deepseek-work', 'deepseek', {}), configDir: '~/.deepseek-work' },
        subscription('go', 'opencode', { OPENCODE_API_KEY: 'saved-go-secret', TOOL_PROFILE: 'go' }),
        subscription('deepseek', 'deepseek', { DEEPSEEK_API_KEY: 'saved-deepseek-secret' }),
      ],
      lastTeamByRepo: {},
      sessionProfiles: {},
    };
    const context: CliRoutesContext = {
      runImpl,
      runAi: vi.fn(),
      listRepos: async () => repos,
      findRepo: async (repoPath) => knownRepoIn(repos, repoPath),
      readSettings: async () => settings,
      firstLaunch: true,
      getBaseEnv: () => baseEnv,
      getPath: async () => '/test/bin',
      getPort: () => port,
    };
    const app = express();
    app.use(express.json());
    registerSetupRoutes(app, context);
    server = createServer(app);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        port = (server.address() as AddressInfo).port;
        resolve();
      });
    });
  });

  afterEach(async () => {
    if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function get(path: string): Promise<Response> {
    return fetch(`http://127.0.0.1:${port}${path}`);
  }

  function post(path: string, body: unknown, origin?: string): Promise<Response> {
    return fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) },
      body: JSON.stringify(body),
    });
  }

  it('returns the server’s pre-seed first-launch state', async () => {
    expect(await (await get('/api/cli/setup')).json()).toEqual({ firstLaunch: true });
  });

  it('keeps the setup acknowledgement when app settings are reopened', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'setup-ack-'));
    try {
      const store = createSettingsStore(dataDir);
      const initial = await store.read();
      expect(initial.setupCheckAcknowledged).toBeUndefined();
      await store.update({ setupCheckAcknowledged: true });
      const reopened = createSettingsStore(dataDir);
      await reopened.update({ theme: 'light' });
      const saved = await createSettingsStore(dataDir).read();
      expect(saved).toMatchObject({ setupCheckAcknowledged: true, theme: 'light', subscriptions: initial.subscriptions });
    } finally {
      await fs.rm(dataDir, { force: true, recursive: true });
    }
  });

  it('uses an executable bundled Codex only when CODEX_BIN was not explicitly set', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'setup-codex-'));
    try {
      const binary = path.join(dir, 'codex');
      const team: Team = { ...TEAM, implementers: [{ backend: 'codex', maxEffort: null }] };
      const findBinary = vi.mocked(resolveCodexBinary);
      findBinary.mockReturnValue(binary);
      await fs.writeFile(binary, '', { mode: 0o700 });
      expect((await post(CHECK, { repo: REPO, team })).status).toBe(200);
      expect(runImpl.mock.lastCall?.[1]?.env?.CODEX_BIN).toBe(binary);

      baseEnv.CODEX_BIN = '/fixture/custom-codex';
      expect((await post(CHECK, { repo: REPO, team })).status).toBe(200);
      expect(runImpl.mock.lastCall?.[1]?.env?.CODEX_BIN).toBe('/fixture/custom-codex');

      settings.subscriptions[0]!.env.CODEX_BIN = '/fixture/work-codex';
      expect((await post(CHECK, { repo: REPO, team })).status).toBe(200);
      expect(runImpl.mock.lastCall?.[1]?.env?.CODEX_BIN).toBe('/fixture/work-codex');
      expect(findBinary).toHaveBeenCalledTimes(1);

      delete baseEnv.CODEX_BIN;
      delete settings.subscriptions[0]!.env.CODEX_BIN;
      await fs.chmod(binary, 0o600);
      expect((await post(CHECK, { repo: REPO, team })).status).toBe(200);
      expect(runImpl.mock.lastCall?.[1]?.env?.CODEX_BIN).toBeUndefined();
    } finally {
      await fs.rm(dir, { force: true, recursive: true });
    }
  });

  it('runs the selected team with ordered routes and limits and returns actionable exit 4 diagnostics', async () => {
    runImpl.mockResolvedValue({
      code: 4,
      stdout: [...REPO_LINES, ...BACKEND_LINES].join('\r\n'),
      stderr: 'impl: fixture warning\n',
      error: null,
    });
    const response = await post(CHECK, { repo: REPO, team: TEAM, env: { TOOL_PROFILE: 'request' } });
    expect(response.status).toBe(200);
    expect(runImpl).toHaveBeenCalledWith(['check', '--repo', REPO], {
      cwd: REPO,
      timeoutMs: 30_000,
      env: {
        PATH: '/test/bin', HOME: '/fixture/home', TOOL_PROFILE: 'work', CODEX_HOME: '/fixture/home/.codex',
        AI_COORDINATOR: 'codex', AI_IMPL_CHAIN: 'opencode,deepseek', AI_IMPL_LIMITS: 'opencode:high+fixed',
      },
    });
    expect(await response.json()).toMatchObject({
      exitCode: 4,
      repository: REPO_LINES,
      backends: [
        { backend: 'opencode', ready: false, readiness: 'not ready: credentials missing (exit 4)', transport: TRANSPORT,
          diagnostics: ['opencode: /test/bin/opencode', 'go credentials: missing'], fixes: ['run: opencode auth login'] },
        { backend: 'deepseek', ready: true, readiness: 'ready', transport: TRANSPORT, fixes: [] },
      ],
      routes: ['usable: deepseek'],
      stderr: ['impl: fixture warning'],
    });
  });

  it('uses a saved repository team or every known backend when the request has no team', async () => {
    settings.lastTeamByRepo[REPO] = TEAM;
    settings.lastTeam = {
      coordinator: { backend: 'agy', model: 'gemini', effort: 'high', mode: 'auto' },
      implementers: [{ backend: 'deepseek', maxEffort: 'medium' }],
    };
    await post(CHECK, { repo: REPO });
    await post(CHECK, { repo: OTHER_REPO });
    await post(CHECK, { repo: REPO, team: null });
    expect(runImpl.mock.calls.map(([, options]) => options?.env?.AI_IMPL_CHAIN)).toEqual(['opencode,deepseek', 'deepseek', ACTIVE_BACKENDS.join(',')]);
    expect(runImpl.mock.calls.map(([, options]) => options?.env?.AI_COORDINATOR)).toEqual(['codex', 'agy', '']);
  });

  it('keeps repository failures and explicit fixes on exit 2', async () => {
    const repository = ['commit: none (make an initial commit first)', 'python: missing (Python 3.9 or newer is required)', 'state: /fixture/state is not writable', 'volume: unknown'];
    runImpl.mockResolvedValue({ code: 2, stdout: [...repository, '== codex ==', 'readiness: not ready (exit 2)', 'Fix: Set CODEX_BIN to the Codex executable.', '== routes ==', 'usable: none'].join('\n'), stderr: '', error: null });
    const response = await post(CHECK, { repo: REPO });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ exitCode: 2, repository, backends: [{ backend: 'codex', ready: false, fixes: ['Set CODEX_BIN to the Codex executable.'] }] });
  });

  it('checks two named accounts with independent limits and safe setup diagnostics', async () => {
    const work = settings.subscriptions[1]!;
    work.name = 'Work';
    work.keychainService = 'fixture-private-keychain';
    work.env.PRIVATE_TOKEN = 'named-secret-one\nnamed-secret-two';
    settings.subscriptions.push({ ...subscription('deepseek-personal', 'deepseek', {}), name: 'Personal' });
    const team: Team = { ...TEAM, implementers: [
      { backend: 'deepseek', subscriptionId: 'deepseek-work', maxEffort: 'high', allowFixed: true },
      { backend: 'deepseek', subscriptionId: 'deepseek-personal', maxEffort: 'low' },
    ] };
    runImpl.mockResolvedValueOnce(CAPABILITY).mockResolvedValueOnce({
      code: 4,
      stdout: [
        '== deepseek@deepseek-work ==', 'account: named-secret-one (deepseek-work)',
        'child config: /fixture/home/.deepseek-work', 'Keychain service fixture-private-keychain',
        'readiness: not ready: credentials missing (exit 4)', 'Fix: Sign in to Work.',
        '== deepseek@deepseek-personal ==', 'account: Personal (deepseek-personal)', 'readiness: ready',
        '== routes ==', 'usable: deepseek@deepseek-personal',
      ].join('\n'),
      stderr: 'named-secret-two',
      error: null,
    });

    const response = await post(CHECK, { repo: REPO, team });
    expect(response.status).toBe(200);
    expect(runImpl.mock.calls[0]).toEqual([['capabilities', '--json'], { cwd: REPO, timeoutMs: 5000 }]);
    const env = runImpl.mock.calls[1]?.[1]?.env;
    expect(env?.AI_IMPL_CHAIN).toBe('deepseek');
    expect(env?.AI_IMPL_LIMITS).toBe('');
    expect(JSON.parse(env!.AI_IMPL_ROUTES_JSON!)).toEqual({ schema: 1, routes: [
      { backend: 'deepseek', subscriptionId: 'deepseek-work', maxEffort: 'high', allowFixed: true },
      { backend: 'deepseek', subscriptionId: 'deepseek-personal', maxEffort: 'low', allowFixed: false },
    ] });
    const result = await response.json();
    expect(result).toMatchObject({
      exitCode: 4,
      backends: [
        { backend: 'deepseek', subscriptionId: 'deepseek-work', accountName: 'Work', ready: false,
          diagnostics: ['child config: ***', 'Keychain service ***'], fixes: ['Sign in to Work.'] },
        { backend: 'deepseek', subscriptionId: 'deepseek-personal', accountName: 'Personal', ready: true },
      ],
      routes: ['usable: deepseek@deepseek-personal'],
      stderr: ['***'],
    });
    expect(JSON.stringify(result)).not.toContain('named-secret');
  });

  it('requires CLI support and exact account headings before reporting success', async () => {
    const team: Team = { ...TEAM, implementers: [{ backend: 'deepseek', subscriptionId: 'deepseek-work', maxEffort: null }] };
    runImpl.mockResolvedValueOnce({ code: 2, stdout: '', stderr: 'private CLI output', error: null });
    const unsupported = await post(CHECK, { repo: REPO, team });
    expect(unsupported.status).toBe(502);
    expect(await unsupported.json()).toEqual({ error: 'Update ai-orchestrator CLI to check named implementer accounts.' });
    expect(runImpl).toHaveBeenCalledTimes(1);

    runImpl.mockResolvedValueOnce(CAPABILITY).mockResolvedValueOnce({
      code: 0, stdout: '== deepseek ==\nreadiness: ready\n', stderr: '', error: null,
    });
    const projected = await post(CHECK, { repo: REPO, team });
    expect(projected.status).toBe(502);
    expect(await projected.json()).toEqual({ error: expect.stringContaining('did not confirm the selected accounts') });
  });

  it('rejects invalid named implementers in request and saved teams without starting the CLI', async () => {
    const team: Team = { ...TEAM, implementers: [{ backend: 'deepseek', subscriptionId: 'removed', maxEffort: null }] };
    const response = await post(CHECK, { repo: REPO, team });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: expect.stringContaining('removed') });
    settings.lastTeam = { ...TEAM, implementers: [{ backend: 'opencode', subscriptionId: 'deepseek-work', maxEffort: null }] };
    const saved = await post(CHECK, { repo: REPO });
    expect(saved.status).toBe(400);
    expect(await saved.json()).toEqual({ error: expect.stringContaining('does not use opencode') });
    expect(runImpl).not.toHaveBeenCalled();
  });

  it('tests the exact saved OpenCode or DeepSeek account and masks a saved secret in diagnostics', async () => {
    runImpl.mockResolvedValueOnce(CAPABILITY).mockResolvedValueOnce({
      code: 4, stdout: '== opencode@go ==\nreadiness: not ready: credentials missing (exit 4)\n', stderr: 'saved-go-secret', error: null,
    });
    const go = await post('/api/subscriptions/go/test', { env: { TOOL_PROFILE: 'request' } });
    expect(go.status).toBe(200);
    expect(await go.json()).toMatchObject({
      exitCode: 4, backends: [{ backend: 'opencode', subscriptionId: 'go', accountName: 'go' }], stderr: ['***'],
    });
    const goEnv = runImpl.mock.lastCall?.[1]?.env;
    expect(goEnv).toMatchObject({ HOME: '/fixture/home', PATH: '/test/bin', AI_COORDINATOR: '', AI_IMPL_CHAIN: 'opencode', AI_IMPL_LIMITS: '' });
    expect(goEnv?.TOOL_PROFILE).toBeUndefined();
    expect(goEnv?.OPENCODE_API_KEY).toBeUndefined();
    expect(JSON.parse(goEnv!.AI_IMPL_ROUTES_JSON!).routes).toMatchObject([{ backend: 'opencode', subscriptionId: 'go' }]);

    runImpl.mockResolvedValueOnce(CAPABILITY).mockResolvedValueOnce({
      code: 0, stdout: '== deepseek@deepseek ==\nreadiness: ready\n', stderr: '', error: null,
    });
    const deepseek = await post('/api/subscriptions/deepseek/test', { repo: OTHER_REPO });
    expect(deepseek.status).toBe(200);
    expect(runImpl).toHaveBeenLastCalledWith(['check', '--repo', OTHER_REPO], expect.objectContaining({
      env: expect.objectContaining({ AI_IMPL_CHAIN: 'deepseek' }),
    }));
    expect(runImpl.mock.lastCall?.[1]?.env?.DEEPSEEK_API_KEY).toBeUndefined();
  });

  it('validates repository paths, selected teams, origins, and subscription backends before running', async () => {
    expect((await post(CHECK, { repo: '/unlisted' })).status).toBe(400);
    expect((await post(CHECK, { repo: REPO, team: { ...TEAM, implementers: [{ backend: 'unknown', maxEffort: null }] } })).status).toBe(400);
    expect((await post(CHECK, { repo: REPO, team: TEAM }, 'https://another-site.test')).status).toBe(403);
    expect((await post('/api/subscriptions/missing/test', {})).status).toBe(404);
    expect((await post('/api/subscriptions/codex-work/test', {})).status).toBe(400);
    expect((await post('/api/subscriptions/go/test', { repo: '/unlisted' })).status).toBe(400);
    repos = [];
    expect(await (await post('/api/subscriptions/go/test', {})).json()).toEqual({ error: 'Add a repository under an allowed root, then try again.' });
    expect(runImpl).not.toHaveBeenCalled();
  });

  it('reports unexpected command failures with the CLI exit code and diagnostic', async () => {
    runImpl.mockResolvedValue({ code: 3, stdout: '', stderr: 'impl: repo not allowed', error: null });
    const response = await post(CHECK, { repo: REPO });
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ code: 3, error: 'impl: repo not allowed' });
  });
});
