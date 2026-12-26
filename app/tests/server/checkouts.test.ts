import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { preflight } from '../../server/acp/preflight.js';
import { resolveCheckout, slugify } from '../../server/git/checkouts.js';
import { startServer } from '../../server/index.js';
import { SessionManager } from '../../server/sessions/sessionManager.js';
import { SessionStore } from '../../server/sessions/sessionStore.js';
import { seedSubscriptions } from '../../server/subscriptions/seed.js';
import type { CoordinatorBackend, SessionMeta, SessionStatus, Subscription, Team } from '../../shared/types.js';

const execFileAsync = promisify(execFile);
const aiHome = path.resolve(import.meta.dirname, '../../..');

const TEAM: Team = {
  coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto' },
  implementers: [{ backend: 'opencode', maxEffort: 'high' }],
};

async function initGitRepo(dir: string, branch = 'main'): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await execFileAsync('git', ['init', '-b', branch], { cwd: dir, shell: false });
  await fs.writeFile(path.join(dir, 'README.md'), 'hello\n', 'utf8');
  await execFileAsync('git', ['add', 'README.md'], { cwd: dir, shell: false });
  await execFileAsync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'],
    { cwd: dir, shell: false },
  );
}

function makeSession(overrides: { id?: string; title?: string; checkoutPath: string; status: SessionStatus }): SessionMeta {
  return {
    id: overrides.id ?? 'sess-1',
    title: overrides.title ?? 'Active work',
    repo: overrides.checkoutPath,
    checkout: { kind: 'current', path: overrides.checkoutPath, branch: 'main' },
    team: TEAM,
    mode: 'auto',
    acpSessionId: 'acp-1',
    status: overrides.status,
    createdAt: '2026-11-26T10:00:00.000Z',
    updatedAt: '2026-11-26T10:00:00.000Z',
    doneAt: null,
  };
}

function httpGetJson(port: number, token: string, reqPath: string): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('slugify', () => {
  it('converts prompts to lowercase ASCII slugs up to 32 chars with collision suffixes', () => {
    expect(slugify('Fix the Login Bug!')).toBe('fix-the-login-bug');
    expect(slugify('  Café & Résumé -- tests  ')).toBe('cafe-resume-tests');
    expect(slugify('!!!')).toBe('session');

    const longSlug = slugify('implement a super long feature name that definitely exceeds thirty two characters');
    expect(longSlug.length).toBeLessThanOrEqual(32);
    expect(longSlug).toMatch(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/);

    expect(slugify('Fix bug', ['fix-bug'])).toBe('fix-bug-2');
    expect(slugify('Fix bug', ['fix-bug', 'fix-bug-2'])).toBe('fix-bug-3');

    const longBase = 'a'.repeat(40);
    const colliding = slugify(longBase, ['a'.repeat(32)]);
    expect(colliding).toBe(`${'a'.repeat(30)}-2`);
    expect(colliding.length).toBe(32);
  });
});

describe('resolveCheckout', () => {
  let tempDir: string;
  let rootDir: string;
  let outsideDir: string;
  let repoDir: string;

  beforeEach(async () => {
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-checkouts-')));
    rootDir = path.join(tempDir, 'workspace');
    outsideDir = path.join(tempDir, 'outside');
    repoDir = path.join(rootDir, 'demo-repo');
    await fs.mkdir(rootDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await initGitRepo(repoDir, 'main');
  });

  afterEach(async () => {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('resolves current checkout with canonical realpath and current branch', async () => {
    const symlinkRepo = path.join(rootDir, 'repo-link');
    await fs.symlink(repoDir, symlinkRepo);

    const checkout = await resolveCheckout({
      repo: symlinkRepo,
      choice: { kind: 'current' },
      roots: [rootDir],
      liveSessions: [],
    });

    expect(checkout).toEqual({
      kind: 'current',
      path: repoDir,
      branch: 'main',
    });
  });

  it('resolves an allowed plain non-Git folder as a current checkout with an empty branch', async () => {
    const plainDir = path.join(rootDir, 'plain-folder');
    await fs.mkdir(plainDir, { recursive: true });

    const checkout = await resolveCheckout({
      repo: plainDir,
      choice: { kind: 'current' },
      roots: [rootDir],
      liveSessions: [],
    });
    expect(checkout).toEqual({ kind: 'current', path: plainDir, branch: '' });

    await expect(
      resolveCheckout({
        repo: plainDir,
        choice: { kind: 'worktree', slug: 'no-git' },
        roots: [rootDir],
        liveSessions: [],
      }),
    ).rejects.toThrow(`Cannot create a worktree because ${plainDir} is not a git repository`);

    const outsidePlain = path.join(outsideDir, 'plain-outside');
    await fs.mkdir(outsidePlain, { recursive: true });
    await expect(
      resolveCheckout({
        repo: outsidePlain,
        choice: { kind: 'current' },
        roots: [rootDir],
        liveSessions: [],
      }),
    ).rejects.toThrow('is not under an allowed root');
  });

  it('creates a worktree on ai/<slug> under <repo parent>/.ai-worktrees/<repo>-<slug>', async () => {
    const checkout = await resolveCheckout({
      repo: repoDir,
      choice: { kind: 'worktree', slug: 'add-tests' },
      roots: [rootDir],
      liveSessions: [],
    });

    const expectedPath = path.join(rootDir, '.ai-worktrees', 'demo-repo-add-tests');
    expect(checkout).toEqual({
      kind: 'worktree',
      path: expectedPath,
      branch: 'ai/add-tests',
      base: 'main',
      repo: repoDir,
    });

    const stat = await fs.stat(expectedPath);
    expect(stat.isDirectory()).toBe(true);

    const { stdout } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: expectedPath,
      shell: false,
    });
    expect(stdout.trim()).toBe('ai/add-tests');
  });

  it.each([undefined, '/fixture/custom roots'])('names the effective roots file on checkout rejection (%s)', async (customRootsFile) => {
    const outsideRepo = path.join(outsideDir, 'other-repo');
    await initGitRepo(outsideRepo, 'main');
    const env = customRootsFile ? { ...process.env, AI_ORCHESTRATOR_ROOTS_FILE: customRootsFile } : undefined;
    const rootsFile = customRootsFile ?? '~/.config/deepseek-impl/roots';

    await expect(
      resolveCheckout({
        repo: outsideRepo,
        choice: { kind: 'current' },
        roots: [rootDir],
        liveSessions: [],
        env,
      }),
    ).rejects.toThrow(`not under an allowed root in ${rootsFile}`);

    await expect(
      resolveCheckout({
        repo: repoDir,
        choice: { kind: 'worktree', slug: 'escape-parent' },
        roots: [repoDir],
        liveSessions: [],
        env,
      }),
    ).rejects.toThrow(`not under an allowed root in ${rootsFile}`);
  });

  it('refuses when the target branch or worktree directory already exists', async () => {
    await execFileAsync('git', ['branch', 'ai/taken-branch'], { cwd: repoDir, shell: false });

    await expect(
      resolveCheckout({
        repo: repoDir,
        choice: { kind: 'worktree', slug: 'taken-branch' },
        roots: [rootDir],
        liveSessions: [],
      }),
    ).rejects.toThrow(/branch.*exists|ai\/taken-branch/i);

    const existingWorktreeDir = path.join(rootDir, '.ai-worktrees', 'demo-repo-taken-dir');
    await fs.mkdir(existingWorktreeDir, { recursive: true });

    await expect(
      resolveCheckout({
        repo: repoDir,
        choice: { kind: 'worktree', slug: 'taken-dir' },
        roots: [rootDir],
        liveSessions: [],
      }),
    ).rejects.toThrow(/directory.*exists|already exists/i);
  });

  it('refuses worktree creation from a detached HEAD', async () => {
    await execFileAsync('git', ['checkout', '--detach', 'HEAD'], { cwd: repoDir, shell: false });

    await expect(
      resolveCheckout({
        repo: repoDir,
        choice: { kind: 'worktree', slug: 'from-detached' },
        roots: [rootDir],
        liveSessions: [],
      }),
    ).rejects.toThrow(/detached HEAD/i);
  });

  it('refuses a checkout held by a live session and names that session title', async () => {
    const symlinkRepo = path.join(rootDir, 'repo-alias');
    await fs.symlink(repoDir, symlinkRepo);

    for (const status of ['starting', 'running', 'waiting'] as const) {
      await expect(
        resolveCheckout({
          repo: repoDir,
          choice: { kind: 'current' },
          roots: [rootDir],
          liveSessions: [makeSession({ title: `Holder ${status}`, checkoutPath: symlinkRepo, status })],
        }),
      ).rejects.toThrow(new RegExp(`Holder ${status}`));
    }

    const checkout = await resolveCheckout({
      repo: repoDir,
      choice: { kind: 'current' },
      roots: [rootDir],
      liveSessions: [
        makeSession({ id: 'idle-1', title: 'Old idle session', checkoutPath: repoDir, status: 'idle' }),
        makeSession({ id: 'disc-1', title: 'Disconnected session', checkoutPath: repoDir, status: 'disconnected' }),
        makeSession({ id: 'err-1', title: 'Errored session', checkoutPath: repoDir, status: 'error' }),
      ],
    });
    expect(checkout).toEqual({ kind: 'current', path: repoDir, branch: 'main' });
  });

  it('refuses a second live SessionManager session on the same checkout and auto-suffixes worktree slugs', async () => {
    const dataDir = path.join(tempDir, 'sm-data');
    const slowScenario = path.join(tempDir, 'slow.json');
    await fs.writeFile(
      slowScenario,
      JSON.stringify({
        steps: [
          { expect: 'prompt' },
          { waitMs: 5000 },
          { stop: 'end_turn' },
        ],
      }),
      'utf8',
    );

    const agyTeam: Team = {
      coordinator: { backend: 'agy', model: 'neon', effort: 'high', mode: 'auto' },
      implementers: [{ backend: 'opencode', maxEffort: 'high' }],
    };

    const store = await SessionStore.open(dataDir);
    const manager = new SessionManager({
      store,
      aiHome,
      getRoots: async () => [rootDir],
      getSubscriptions: async () => seedSubscriptions(),
      baseEnv: {
        ...process.env,
        AI_ORCHESTRATOR_FAKE_AGENT: slowScenario,
      },
    });

    try {
      const first = await manager.create({
        repo: repoDir,
        choice: { kind: 'current' },
        team: agyTeam,
        prompt: 'Primary checkout holder',
      });

      await expect(
        manager.create({
          repo: repoDir,
          choice: { kind: 'current' },
          team: agyTeam,
          prompt: 'Second checkout attempt',
        }),
      ).rejects.toThrow(/Primary checkout holder/);

      expect((await store.list()).map((s) => s.id)).toEqual([first.id]);

      const wt1 = await manager.create({
        repo: repoDir,
        choice: { kind: 'worktree' },
        team: agyTeam,
        prompt: 'Fix tests now',
      });
      const wt2 = await manager.create({
        repo: repoDir,
        choice: { kind: 'worktree' },
        team: agyTeam,
        prompt: 'Fix tests now',
      });
      expect(wt1.checkout.branch).toBe('ai/fix-tests-now');
      expect(wt2.checkout.branch).toBe('ai/fix-tests-now-2');
    } finally {
      await manager.closeAll();
    }
  });
});

type CoordinatorSubscription = Subscription & { backend: CoordinatorBackend };

function coordinatorSubscription(overrides: Partial<CoordinatorSubscription> = {}): CoordinatorSubscription {
  return {
    id: 'claude',
    name: 'Claude',
    backend: 'claude',
    enabled: true,
    isDefault: true,
    configDir: null,
    preLaunchCommand: null,
    env: {},
    models: null,
    showQuota: true,
    ...overrides,
  };
}

describe('preflight', () => {
  let tempDir: string;
  let binDir: string;
  let fakeHome: string;

  const personal = coordinatorSubscription({ name: 'Claude · Personal', configDir: '~/.claude-personal' });
  const work = coordinatorSubscription({ id: 'claude-work', name: 'Claude · Work', configDir: '~/.claude-work' });
  const agy = coordinatorSubscription({ id: 'agy', name: 'Antigravity', backend: 'agy' });

  beforeEach(async () => {
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-preflight-')));
    binDir = path.join(tempDir, 'bin');
    fakeHome = path.join(tempDir, 'home');
    await fs.mkdir(binDir, { recursive: true });
    await fs.mkdir(fakeHome, { recursive: true });
  });

  afterEach(async () => {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  async function writeClaudeStub(expectedConfigDir: string, loggedIn: boolean): Promise<void> {
    const claudeScript = path.join(binDir, 'claude');
    await fs.writeFile(
      claudeScript,
      [
        '#!/bin/sh',
        `if [ "$CLAUDE_CONFIG_DIR" != "${expectedConfigDir}" ]; then echo "wrong config dir" >&2; exit 1; fi`,
        'if [ -n "$CLAUDECODE" ]; then echo "claudecode leaked" >&2; exit 1; fi',
        `echo '{"loggedIn": ${loggedIn}}'`,
        loggedIn ? 'exit 0' : 'exit 1',
      ].join('\n'),
      { encoding: 'utf8', mode: 0o755 },
    );
    await fs.chmod(claudeScript, 0o755);
  }

  it('checks agy on login PATH and login status, and serves GET /api/subscriptions/:id/preflight', async () => {
    const missingAgy = await preflight(agy, {
      getPath: async () => binDir,
      baseEnv: { HOME: fakeHome },
    });
    expect(missingAgy).toEqual({ ok: false, problem: 'agy CLI not found on PATH. Install the Antigravity CLI, then try again.' });

    const agyScript = path.join(binDir, 'agy');
    await fs.writeFile(
      agyScript,
      '#!/bin/sh\necho \'{"status":"ERROR","error":"authentication required"}\'\nexit 1\n',
      { encoding: 'utf8', mode: 0o755 },
    );
    await fs.chmod(agyScript, 0o755);

    const loggedOut = await preflight(agy, {
      getPath: async () => binDir,
      baseEnv: { HOME: fakeHome },
    });
    expect(loggedOut).toMatchObject({ ok: false, fix: 'agy acp --login' });

    await fs.writeFile(agyScript, '#!/bin/sh\necho \'{"status":"SUCCESS"}\'\n', {
      encoding: 'utf8',
      mode: 0o755,
    });
    await fs.chmod(agyScript, 0o755);

    const dataDir = path.join(tempDir, 'data');
    const server = await startServer({
      dataDir,
      getPath: async () => binDir,
      baseEnv: { HOME: fakeHome },
    });
    try {
      const okRes = await httpGetJson(server.port, server.token, '/api/subscriptions/agy/preflight');
      expect(okRes.status).toBe(200);
      expect(okRes.body).toEqual({ ok: true });

      const nonCoordinator = await httpGetJson(server.port, server.token, '/api/subscriptions/opencode/preflight');
      expect(nonCoordinator.status).toBe(400);

      const unknown = await httpGetJson(server.port, server.token, '/api/subscriptions/nope/preflight');
      expect(unknown.status).toBe(404);

      const oldRoute = await fetch(`http://127.0.0.1:${server.port}/api/preflight/agy`, {
        headers: { Authorization: `Bearer ${server.token}` },
      });
      expect(oldRoute.status).toBe(404);
    } finally {
      await server.close();
    }
  });

  async function preflightAgyStub(script: string, timeoutMs?: number) {
    const agyScript = path.join(binDir, 'agy');
    await fs.writeFile(agyScript, `#!/bin/sh\n${script}\n`, { encoding: 'utf8', mode: 0o755 });
    await fs.chmod(agyScript, 0o755);
    return preflight(agy, {
      getPath: async () => binDir,
      baseEnv: { HOME: fakeHome },
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  }

  it('asks for an agy login only when agy says it is not logged in', async () => {
    const notLoggedIn = { ok: false, problem: 'agy is not logged in', fix: 'agy acp --login' };
    expect(await preflightAgyStub(`echo 'Error: login required' >&2\nexit 1`)).toEqual(notLoggedIn);
    expect(await preflightAgyStub(`echo '{"status":"ERROR"}'`)).toEqual(notLoggedIn);
  });

  it('says the agy login could not be checked when agy fails for another reason', async () => {
    expect(await preflightAgyStub(`echo 'connecting' >&2\necho 'network unreachable' >&2\necho >&2\nexit 1`)).toEqual({
      ok: false,
      problem: 'Could not check the agy login: network unreachable',
    });
    expect(await preflightAgyStub('echo not json')).toEqual({ ok: false, problem: 'Could not check the agy login' });
    expect(await preflightAgyStub('exec /bin/sleep 5', 200)).toEqual({ ok: false, problem: 'Could not check the agy login' });
  });
});
