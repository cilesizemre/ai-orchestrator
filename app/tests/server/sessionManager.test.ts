import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { AcpClient } from '../../server/acp/acpClient.js';
import { worktreePath } from '../../server/git/checkouts.js';
import { startServer } from '../../server/index.js';
import { PlanWatcher } from '../../server/impl/planReader.js';
import { EventLog } from '../../server/sessions/eventLog.js';
import { roleText } from '../../server/sessions/roleText.js';
import { SessionManager } from '../../server/sessions/sessionManager.js';
import { SessionStore } from '../../server/sessions/sessionStore.js';
import type { ClientCommand, ServerEvent } from '../../shared/protocol.js';
import type { CoordinatorMode, LoggedEvent, SessionStatus, Subscription, Team } from '../../shared/types.js';

const execFileAsync = promisify(execFile);
const aiHome = path.resolve(import.meta.dirname, '../../..');
const scenariosDir = path.resolve(import.meta.dirname, '../fake-agent/scenarios');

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function subscription(overrides: Partial<Subscription> = {}): Subscription {
  return {
    id: 'codex',
    name: 'Codex · Personal',
    backend: 'codex',
    enabled: true,
    isDefault: true,
    configDir: null,
    preLaunchCommand: null,
    env: { CODEX_HOME: '~/.codex-personal' },
    models: null,
    showQuota: true,
    ...overrides,
  };
}

const agySubscription = subscription({
  id: 'agy',
  name: 'Antigravity',
  backend: 'agy',
  configDir: null,
  preLaunchCommand: null,
  env: {},
});

function agentRunning(scenarioPath: string): Promise<boolean> {
  return execFileAsync('pgrep', ['-f', scenarioPath]).then(() => true, () => false);
}

async function stopLeftoverAgents(scenarioPath: string): Promise<void> {
  await execFileAsync('pkill', ['-KILL', '-f', scenarioPath]).catch(() => {});
}

async function readLines(filePath: string): Promise<string[]> {
  try {
    const text = await fs.readFile(filePath, 'utf8');
    return text.split('\n').filter((line) => line.length > 0);
  } catch {
    return [];
  }
}

async function collectEvents(log: EventLog, after?: number): Promise<LoggedEvent[]> {
  const result: LoggedEvent[] = [];
  for await (const item of log.read(after)) {
    result.push(item);
  }
  return result;
}

function waitForStatus(
  manager: SessionManager,
  store: SessionStore,
  sessionId: string,
  target: SessionStatus,
  timeoutMs = 5_000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      resolve();
    };
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      unsubscribe();
      reject(new Error(`Timed out waiting for session ${sessionId} status ${target}`));
    }, timeoutMs);
    const unsubscribe = manager.subscribe((event) => {
      if (event.type === 'session.updated' && event.session.id === sessionId && event.session.status === target) {
        done();
      }
    });
    void store.get(sessionId).then((meta) => {
      if (meta?.status === target) {
        done();
      }
    });
  });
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

describe('SessionManager', () => {
  let tempDir: string;
  let dataDir: string;
  let repoDir: string;
  let binDir: string;
  let rootsFile: string;
  let preLaunchLogFile: string;
  let subscriptions: Subscription[];
  let managers: SessionManager[];

  const codexTeam: Team = {
    coordinator: { backend: 'codex', model: 'sol', effort: 'high', mode: 'auto' },
    implementers: [
      { backend: 'opencode', maxEffort: 'high' },
      { backend: 'codex', maxEffort: 'medium' },
    ],
  };

  const agyTeam: Team = {
    coordinator: { backend: 'agy', model: 'neon', effort: 'high', mode: 'auto' },
    implementers: [{ backend: 'opencode', maxEffort: 'high' }],
  };

  beforeEach(async () => {
    managers = [];
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-sm-')));
    dataDir = path.join(tempDir, 'data');
    repoDir = path.join(tempDir, 'repo');
    binDir = path.join(tempDir, 'bin');
    rootsFile = path.join(tempDir, 'roots');
    preLaunchLogFile = path.join(tempDir, 'pre-launch.log');
    subscriptions = [subscription(), agySubscription];
    await fs.mkdir(dataDir, { recursive: true });
    await fs.mkdir(binDir, { recursive: true });
    await initGitRepo(repoDir, 'main');
    await fs.writeFile(rootsFile, `${tempDir}\n`, 'utf8');


    const preLaunchScript = path.join(binDir, 'log-pre-launch');
    await fs.writeFile(
      preLaunchScript,
      `#!/bin/sh\nprintf '%s %s\\n' "$1" "$CODEX_HOME" >> "${preLaunchLogFile}"\n`,
      { encoding: 'utf8', mode: 0o755 },
    );
    await fs.chmod(preLaunchScript, 0o755);

    const failingScript = path.join(binDir, 'failing-pre-launch');
    await fs.writeFile(
      failingScript,
      `#!/bin/sh\nprintf 'fail\\n' >> "${preLaunchLogFile}"\necho "sync broken" >&2\nexit 1\n`,
      { encoding: 'utf8', mode: 0o755 },
    );
    await fs.chmod(failingScript, 0o755);
  });

  afterEach(async () => {
    for (const manager of managers) {
      await manager.closeAll();
    }
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  function makeManager(
    store: SessionStore,
    scenarioPath: string,
    opts?: { aiHome?: string; planWatcher?: PlanWatcher; getSubscriptions?: () => Promise<Subscription[]>; agentStartupTimeoutMs?: number },
  ): SessionManager {
    const testPath = `${binDir}${path.delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`;
    const manager = new SessionManager({
      store,
      aiHome: opts?.aiHome ?? aiHome,
      getPath: async () => testPath,
      getRoots: async () => [tempDir],
      baseEnv: {
        ...process.env,
        AI_ORCHESTRATOR_FAKE_AGENT: scenarioPath,
      },
      getSubscriptions: opts?.getSubscriptions ?? (async () => subscriptions),
      planWatcher: opts?.planWatcher,
      ...(opts?.agentStartupTimeoutMs !== undefined ? { agentStartupTimeoutMs: opts.agentStartupTimeoutMs } : {}),
    });
    managers.push(manager);
    return manager;
  }

  it('creates, configures, closes and reopens Codex with its role, model, effort and session intact', async () => {
    const store = await SessionStore.open(dataDir);
    const manager = makeManager(store, path.join(scenariosDir, 'hello.json'));
    const team: Team = {
      coordinator: { backend: 'codex', model: 'sol', effort: 'max', mode: 'auto' },
      implementers: [{ backend: 'codex', maxEffort: 'high' }],
    };
    const session = await manager.create({ repo: repoDir, choice: { kind: 'current' }, team, prompt: 'Hello Codex' });
    await waitForStatus(manager, store, session.id, 'idle');
    const originalAcpId = (await store.get(session.id))!.acpSessionId;
    await manager.close(session.id);
    await manager.open(session.id);
    const messages = (await collectEvents(new EventLog(store.eventLogPath(session.id))))
      .filter(event => event.dir === 'out' && isRecord(event.payload))
      .map(event => event.payload as Record<string, unknown>);
    const created = messages.find(message => message.method === 'session/new')!;
    const loaded = messages.find(message => message.method === 'session/load')!;
    const role = await roleText(session.team, subscriptions.find(sub => sub.backend === 'codex')!, aiHome);
    expect(role).toContain('codex');
    expect(role).toContain('Effort limits: codex high');
    expect(created.params).toMatchObject({ systemPrompt: { mode: 'append', content: [{ type: 'text', text: role }] } });
    expect(loaded.params).toMatchObject({ sessionId: originalAcpId, systemPrompt: { mode: 'append', content: [{ type: 'text', text: role }] } });
    const configuration = messages.filter(message => message.method === 'session/set_config_option').map(message => message.params);
    expect(configuration).toEqual([
      expect.objectContaining({ configId: 'model', value: 'gpt-6.2-sol' }),
      expect.objectContaining({ configId: 'reasoning_effort', value: 'max' }),
      expect.objectContaining({ configId: 'model', value: 'gpt-6.2-sol' }),
      expect.objectContaining({ configId: 'reasoning_effort', value: 'max' }),
    ]);
    expect(messages.filter(message => message.method === 'session/set_mode').map(message => message.params)).toEqual([
      expect.objectContaining({ modeId: 'agent' }), expect.objectContaining({ modeId: 'agent' }),
    ]);
    expect((await store.get(session.id))?.acpSessionId).toBe(originalAcpId);
  });

  it('publishes starting before a delayed session load and refuses prompts until reopening finishes', async () => {
    const scenario = JSON.parse(await fs.readFile(path.join(scenariosDir, 'hello.json'), 'utf8'));
    const delayed = path.join(tempDir, 'delayed-load.json');
    await fs.writeFile(delayed, JSON.stringify({ ...scenario, loadDelayMs: 300 }));
    const store = await SessionStore.open(dataDir);
    const manager = makeManager(store, delayed);
    const team: Team = { coordinator: { backend: 'codex', model: 'sol', effort: 'low', mode: 'auto' }, implementers: [{ backend: 'codex', maxEffort: 'low' }] };
    const session = await manager.create({ repo: repoDir, choice: { kind: 'current' }, team, prompt: 'Hello' });
    await waitForStatus(manager, store, session.id, 'idle');
    await manager.close(session.id);
    const statuses: SessionStatus[] = [];
    manager.subscribe(event => { if (event.type === 'session.updated' && event.session.id === session.id) statuses.push(event.session.status); });
    const opening = manager.open(session.id);
    await waitForStatus(manager, store, session.id, 'starting');
    expect((await store.get(session.id))?.status).toBe('starting');
    await expect(manager.prompt(session.id, 'Too early')).rejects.toThrow('Session is starting');
    await opening;
    expect(statuses[0]).toBe('starting');
    expect(statuses.at(-1)).toBe('idle');
    const messages = (await collectEvents(new EventLog(store.eventLogPath(session.id))))
      .filter(event => event.dir === 'out' && isRecord(event.payload) && event.payload.method === 'session/prompt');
    expect(messages).toHaveLength(1);
  });

  it('drains creates blocked before publishing metadata and rejects new creates on shutdown', async () => {
    const store = await SessionStore.open(dataDir);
    let release!: () => void;
    let observed!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const requested = new Promise<void>(resolve => { observed = resolve; });
    const manager = makeManager(store, path.join(scenariosDir, 'hello.json'), {
      getSubscriptions: async () => { observed(); await gate; return subscriptions; },
    });
    const creating = manager.create({ repo: repoDir, choice: { kind: 'current' }, team: agyTeam, prompt: 'Hello' })
      .then(() => 'created', (err: Error) => err.message);
    await requested;
    let closed = false;
    const closing = manager.closeAll().then(() => { closed = true; });
    try {
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(closed).toBe(false);
      release();
      await closing;
      expect(await creating).toBe('The app is shutting down');
      expect(await store.list()).toEqual([]);
      await expect(manager.create({ repo: repoDir, choice: { kind: 'current' }, team: agyTeam, prompt: 'Again' }))
        .rejects.toThrow('The app is shutting down');
    } finally {
      release();
      await closing;
    }
  });

  it('drains a published create waiting for ACP startup before shutdown flushes', async () => {
    const store = await SessionStore.open(dataDir);
    const manager = makeManager(store, path.join(scenariosDir, 'hello.json'));
    const start = AcpClient.start.bind(AcpClient);
    let release!: () => void;
    let observed!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const requested = new Promise<void>(resolve => { observed = resolve; });
    const delayedStart = vi.spyOn(AcpClient, 'start').mockImplementationOnce(async (...args) => {
      observed();
      await gate;
      return start(...args);
    });
    const creating = manager.create({ repo: repoDir, choice: { kind: 'current' }, team: agyTeam, prompt: 'Hello' })
      .then(() => 'created', (err: Error) => err.message);
    try {
      await requested;
      let closed = false;
      const closing = manager.closeAll().then(() => { closed = true; });
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(closed).toBe(false);
      release();
      await closing;
      expect(await creating).toBe('Session was closed while starting');
      const sessions = await store.list();
      expect(sessions).toHaveLength(1);
      expect(sessions[0]!.status).toBe('idle');
      expect(manager.getSessionContext(sessions[0]!.id)).toBeNull();
    } finally {
      release();
      await creating;
      delayedStart.mockRestore();
    }
  });

  describe('with an agent that never answers startup', () => {
    let scenarioPath: string;
    let helloScenario: Record<string, unknown>;

    beforeEach(async () => {
      scenarioPath = path.join(tempDir, `hanging-${crypto.randomUUID()}.json`);
      helloScenario = JSON.parse(await fs.readFile(path.join(scenariosDir, 'hello.json'), 'utf8'));
    });

    afterEach(async () => {
      await stopLeftoverAgents(scenarioPath);
    });

    async function writeScenario(hangOn?: 'initialize' | 'session/new' | 'session/load'): Promise<void> {
      await fs.writeFile(scenarioPath, JSON.stringify(hangOn ? { ...helloScenario, hangOn } : helloScenario));
    }

    async function startHangingCreate(manager: SessionManager, store: SessionStore) {
      await writeScenario('initialize');
      const creating = manager.create({ repo: repoDir, choice: { kind: 'current' }, team: agyTeam, prompt: 'Hello' })
        .then(() => 'created', (err: Error) => err.message);
      const id = await vi.waitFor(async () => {
        const [session] = await store.list();
        expect(session?.status).toBe('starting');
        expect(await agentRunning(scenarioPath)).toBe(true);
        return session!.id;
      }, { timeout: 5_000 });
      return { id, creating };
    }

    it('close() stops the agent, ends the create and frees the checkout', async () => {
      const store = await SessionStore.open(dataDir);
      const manager = makeManager(store, scenarioPath);
      const { id, creating } = await startHangingCreate(manager, store);

      await manager.close(id);

      expect(await creating).not.toBe('created');
      expect(await agentRunning(scenarioPath)).toBe(false);
      expect((await store.get(id))?.status).toBe('idle');

      await writeScenario();
      const second = await manager.create({ repo: repoDir, choice: { kind: 'current' }, team: agyTeam, prompt: 'Again' });
      await waitForStatus(manager, store, second.id, 'idle');
      await manager.closeAll();
    }, 20_000);

    it('closeAll() stops the agent and settles during startup', async () => {
      const store = await SessionStore.open(dataDir);
      const manager = makeManager(store, scenarioPath);
      const { creating } = await startHangingCreate(manager, store);

      await manager.closeAll();

      expect(await creating).not.toBe('created');
      expect(await agentRunning(scenarioPath)).toBe(false);
    }, 20_000);

    it('delete() stops the agent and the session does not come back', async () => {
      const store = await SessionStore.open(dataDir);
      const manager = makeManager(store, scenarioPath);
      const { id, creating } = await startHangingCreate(manager, store);

      await manager.delete(id, { removeWorktree: false });

      expect(await creating).not.toBe('created');
      expect(await agentRunning(scenarioPath)).toBe(false);
      expect(await store.get(id)).toBeNull();
    }, 20_000);

    it('close() stops the agent and ends an open that hangs on initialize', async () => {
      const store = await SessionStore.open(dataDir);
      const manager = makeManager(store, scenarioPath);
      await writeScenario();
      const session = await manager.create({ repo: repoDir, choice: { kind: 'current' }, team: agyTeam, prompt: 'Hello' });
      await waitForStatus(manager, store, session.id, 'idle');
      await manager.close(session.id);
      await writeScenario('initialize');

      const opening = manager.open(session.id).then(() => 'opened', (err: Error) => err.message);
      await vi.waitFor(async () => expect(await agentRunning(scenarioPath)).toBe(true), { timeout: 5_000 });
      await manager.close(session.id);

      expect(await opening).not.toBe('opened');
      expect(await agentRunning(scenarioPath)).toBe(false);
    }, 20_000);

    it('fails startup with a clear message when the agent does not answer session/load or session/new in time', async () => {
      const store = await SessionStore.open(dataDir);
      const manager = makeManager(store, scenarioPath, { agentStartupTimeoutMs: 2_000 });
      await writeScenario();
      const session = await manager.create({ repo: repoDir, choice: { kind: 'current' }, team: agyTeam, prompt: 'Hello' });
      await waitForStatus(manager, store, session.id, 'idle');
      await manager.close(session.id);

      await writeScenario('session/load');
      await expect(manager.open(session.id)).rejects.toThrow('The agent did not answer "session/load" within 2 seconds');
      expect((await store.get(session.id))?.status).toBe('error');
      expect(await agentRunning(scenarioPath)).toBe(false);

      await writeScenario('session/new');
      await expect(manager.create({ repo: repoDir, choice: { kind: 'current' }, team: agyTeam, prompt: 'Again' }))
        .rejects.toThrow('The agent did not answer "session/new" within 2 seconds');
      const failed = (await store.list()).find((meta) => meta.id !== session.id);
      expect(failed?.status).toBe('error');
      expect(await agentRunning(scenarioPath)).toBe(false);
    }, 30_000);
  });

  it('tracks an open blocked on its first metadata read during shutdown', async () => {
    const store = await SessionStore.open(dataDir);
    const manager = makeManager(store, path.join(scenariosDir, 'hello.json'));
    const session = await manager.create({ repo: repoDir, choice: { kind: 'current' }, team: agyTeam, prompt: 'Hello' });
    await waitForStatus(manager, store, session.id, 'idle');
    await manager.close(session.id);
    const get = store.get.bind(store);
    let release!: () => void;
    let observed!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const requested = new Promise<void>(resolve => { observed = resolve; });
    const delayedGet = vi.spyOn(store, 'get').mockImplementationOnce(async (id) => {
      observed();
      await gate;
      return get(id);
    });
    const opening = manager.open(session.id).then(() => 'opened', (err: Error) => err.message);
    try {
      await requested;
      let closed = false;
      const closing = manager.closeAll().then(() => { closed = true; });
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(closed).toBe(false);
      release();
      await closing;
      expect(await opening).toBe('The app is shutting down');
      expect((await get(session.id))?.status).toBe('idle');
    } finally {
      release();
      await opening;
      delayedGet.mockRestore();
    }
  });

  it('waits for a pending metadata write before closing all sessions', async () => {
    const store = await SessionStore.open(dataDir);
    const manager = makeManager(store, path.join(scenariosDir, 'hello.json'));
    const session = await manager.create({ repo: repoDir, choice: { kind: 'current' }, team: agyTeam, prompt: 'Hello' });
    await waitForStatus(manager, store, session.id, 'idle');
    const actualRename = fs.rename.bind(fs);
    let unblock!: () => void;
    let observed!: () => void;
    const gate = new Promise<void>(resolve => { unblock = resolve; });
    const started = new Promise<void>(resolve => { observed = resolve; });
    const rename = vi.spyOn(fs, 'rename').mockImplementationOnce(async (from, to) => {
      observed();
      await gate;
      await actualRename(from, to);
    });
    const write = store.put({ ...(await store.get(session.id))!, title: 'Last streamed title' });
    try {
      await started;
      let finished = false;
      const shutdown = manager.closeAll().then(() => { finished = true; });
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(finished).toBe(false);
      unblock();
      await shutdown;
      await write;
      expect((await store.get(session.id))?.title).toBe('Last streamed title');
      expect((await fs.readdir(path.join(dataDir, 'sessions', session.id))).some(name => name.startsWith('.session.json.tmp'))).toBe(false);
    } finally {
      unblock();
      await write;
      rename.mockRestore();
    }
  });

  it('reports a failed agent title save and closes the session without an unhandled rejection', async () => {
    const store = await SessionStore.open(dataDir);
    const manager = makeManager(store, path.join(scenariosDir, 'hello.json'));
    const put = store.put.bind(store);
    vi.spyOn(store, 'put').mockImplementation(async (meta) => {
      if (meta.title === 'Greeting') throw new Error('No space left on device');
      return put(meta);
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    const logError = new Promise<string>((resolve) => {
      manager.subscribe((event) => {
        if (event.type === 'session.logError') resolve(event.sessionId);
      });
    });
    try {
      const session = await manager.create({ repo: repoDir, choice: { kind: 'current' }, team: agyTeam, prompt: 'Hello' });
      expect(await logError).toBe(session.id);
      await vi.waitFor(() => expect(manager.listLiveSessions().map(live => live.id)).not.toContain(session.id));
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      vi.mocked(store.put).mockRestore();
    }
  });

  it('watches the session plan file while the session is open and stops after close', async () => {
    const store = await SessionStore.open(dataDir);
    let manager!: SessionManager;
    const planWatcher = new PlanWatcher({
      pollIntervalMs: 30,
      onUpdate: (event) => manager.emitExternalEvent(event),
    });
    manager = makeManager(store, path.join(scenariosDir, 'hello.json'), { planWatcher });
    const planEvents: ServerEvent[] = [];
    manager.subscribe((event) => {
      if (event.type === 'plan.updated') {
        planEvents.push(event);
      }
    });

    const session = await manager.create({
      repo: repoDir,
      choice: { kind: 'current' },
      team: codexTeam,
      prompt: 'Plan two tasks',
    });
    await waitForStatus(manager, store, session.id, 'idle');

    const planPath = store.planPath(session.id);
    const plan = { schema: 1, tasks: [{ id: '1', title: 'Add parser', done: false }], updated_at: null };
    await fs.writeFile(planPath, JSON.stringify(plan), 'utf8');
    const deadline = Date.now() + 4_000;
    while (planEvents.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(planEvents).toEqual([
      {
        type: 'plan.updated',
        sessionId: session.id,
        plan: { tasks: [{ id: '1', title: 'Add parser', done: false }], updatedAt: null },
      },
    ]);

    await manager.close(session.id);
    await fs.writeFile(planPath, JSON.stringify({ ...plan, tasks: [{ ...plan.tasks[0], done: true }] }), 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(planEvents).toHaveLength(1);
  });

  it('creates an agy session without systemPrompt or pre-launch command and uses catalog model id and thought_level', async () => {
    subscriptions = [subscription({ preLaunchCommand: 'failing-pre-launch' }), agySubscription];

    const store = await SessionStore.open(dataDir);
    const manager = makeManager(store, path.join(scenariosDir, 'hello.json'));

    await expect(
      manager.create({ repo: repoDir, choice: { kind: 'current' }, team: codexTeam, prompt: 'Blocked codex' }),
    ).rejects.toThrow(/Codex · Personal.*sync broken/);
    expect(await readLines(preLaunchLogFile)).toEqual(['fail']);

    const agyDone = new Promise<string>((resolve) => {
      const unsub = manager.subscribe((event) => {
        if (event.type === 'session.updated' && event.session.status === 'idle') {
          unsub();
          resolve(event.session.id);
        }
      });
    });

    const agySession = await manager.create({
      repo: repoDir,
      choice: { kind: 'current' },
      team: agyTeam,
      prompt: 'Run agy',
    });
    expect(await agyDone).toBe(agySession.id);

    const events = await collectEvents(new EventLog(store.eventLogPath(agySession.id)));
    const outMessages = events
      .filter((e) => e.dir === 'out' && isRecord(e.payload) && typeof e.payload.method === 'string')
      .map((e) => e.payload as Record<string, unknown>);

    expect(outMessages.map((m) => m.method)).toEqual([
      'initialize',
      'session/new',
      'session/set_config_option',
      'session/set_config_option',
      'session/set_mode',
      'session/prompt',
    ]);

    const newParams = outMessages[1]?.params as Record<string, unknown>;
    expect(newParams.systemPrompt).toBeUndefined();
    expect(newParams._meta).toBeUndefined();

    expect(outMessages[2]?.params).toMatchObject({ configId: 'model', value: 'gemini-4-neon' });
    expect(outMessages[3]?.params).toMatchObject({ configId: 'thought_level', value: 'high' });
    expect(outMessages[4]?.params).toMatchObject({ modeId: 'auto' });
    expect(await readLines(preLaunchLogFile)).toEqual(['fail']);
    expect((await store.get(agySession.id))?.team.coordinator.subscriptionId).toBe('agy');
  });

  it('runs each pre-launch command once per subscription with that subscription env', async () => {
    const home = process.env.HOME || os.homedir();
    subscriptions = [
      subscription({ preLaunchCommand: 'log-pre-launch personal' }),
      subscription({
        id: 'codex-work',
        name: 'Codex · Work',
        isDefault: false,
        env: { CODEX_HOME: '~/.codex-work' },
        preLaunchCommand: 'log-pre-launch work',
      }),
      agySubscription,
    ];
    const store = await SessionStore.open(dataDir);
    const manager = makeManager(store, path.join(scenariosDir, 'hello.json'));
    const workTeam: Team = { ...codexTeam, coordinator: { ...codexTeam.coordinator, subscriptionId: 'codex-work' } };

    const createdIds: string[] = [];
    for (const team of [codexTeam, workTeam, codexTeam, workTeam]) {
      const session = await manager.create({ repo: repoDir, choice: { kind: 'current' }, team, prompt: 'Hello' });
      await waitForStatus(manager, store, session.id, 'idle');
      createdIds.push(session.id);
    }

    expect(await readLines(preLaunchLogFile)).toEqual([
      `personal ${path.join(home, '.codex-personal')}`,
      `work ${path.join(home, '.codex-work')}`,
    ]);
    const storedIds = await Promise.all(
      createdIds.map(async (id) => (await store.get(id))?.team.coordinator.subscriptionId),
    );
    expect(storedIds).toEqual(['codex', 'codex-work', 'codex', 'codex-work']);
    expect(await manager.getSessionSubscriptionId(createdIds[1] ?? '')).toBe('codex-work');
  });

  it('runs a failed pre-launch command again on the next create and caches it once fixed', async () => {
    subscriptions = [subscription({ preLaunchCommand: 'failing-pre-launch' }), agySubscription];
    const store = await SessionStore.open(dataDir);
    const manager = makeManager(store, path.join(scenariosDir, 'hello.json'));
    const createCodex = () =>
      manager.create({ repo: repoDir, choice: { kind: 'current' }, team: codexTeam, prompt: 'Hello' });

    await expect(createCodex()).rejects.toThrow('Pre-launch command for "Codex · Personal" failed (exit code 1): sync broken');
    await expect(createCodex()).rejects.toThrow('Pre-launch command for "Codex · Personal" failed (exit code 1): sync broken');
    expect(await readLines(preLaunchLogFile)).toEqual(['fail', 'fail']);
    expect(await store.list()).toEqual([]);

    subscriptions = [subscription({ preLaunchCommand: 'log-pre-launch fixed' }), agySubscription];
    const first = await createCodex();
    await waitForStatus(manager, store, first.id, 'idle');
    const second = await createCodex();
    await waitForStatus(manager, store, second.id, 'idle');

    expect((await readLines(preLaunchLogFile)).slice(2).map((line) => line.split(' ')[0])).toEqual(['fixed']);
  });

  it('leaves the slug available after a failed worktree pre-launch command', async () => {
    const store = await SessionStore.open(dataDir);
    const manager = makeManager(store, path.join(scenariosDir, 'hello.json'));
    const slug = 'retry-pre-launch';
    const create = () => manager.create({ repo: repoDir, choice: { kind: 'worktree', slug }, team: codexTeam, prompt: 'Hello' });
    subscriptions = [subscription({ preLaunchCommand: 'failing-pre-launch' }), agySubscription];

    await expect(create()).rejects.toThrow('sync broken');
    await expect(fs.lstat(worktreePath(repoDir, slug))).rejects.toMatchObject({ code: 'ENOENT' });
    const { stdout } = await execFileAsync('git', ['branch', '--list', `ai/${slug}`], { cwd: repoDir });
    expect(stdout).toBe('');
    expect(await store.list()).toEqual([]);

    subscriptions = [subscription({ preLaunchCommand: null }), agySubscription];
    const session = await create();
    await waitForStatus(manager, store, session.id, 'idle');
    expect(session.checkout).toMatchObject({ kind: 'worktree', branch: `ai/${slug}` });
  });

  it('rolls back a clean created worktree and branch when initial session storage fails', async () => {
    const store = await SessionStore.open(dataDir);
    const manager = makeManager(store, path.join(scenariosDir, 'hello.json'));
    const slug = 'retry-storage';
    const checkout = worktreePath(repoDir, slug);
    const create = () => manager.create({ repo: repoDir, choice: { kind: 'worktree', slug }, team: agyTeam, prompt: 'Hello' });
    vi.spyOn(store, 'put').mockImplementationOnce(async () => {
      expect((await fs.stat(checkout)).isDirectory()).toBe(true);
      throw new Error('Session storage unavailable');
    });

    await expect(create()).rejects.toThrow('Session storage unavailable');
    await expect(fs.lstat(checkout)).rejects.toMatchObject({ code: 'ENOENT' });
    const { stdout } = await execFileAsync('git', ['branch', '--list', `ai/${slug}`], { cwd: repoDir });
    expect(stdout).toBe('');
    expect(await store.list()).toEqual([]);

    const session = await create();
    await waitForStatus(manager, store, session.id, 'idle');
    expect(session.checkout).toMatchObject({ path: checkout, branch: `ai/${slug}` });
  });

  it('records an error session and keeps ignored files if worktree rollback is unsafe', async () => {
    await fs.appendFile(path.join(repoDir, '.git', 'info', 'exclude'), '\nstartup-local.txt\n');
    const store = await SessionStore.open(dataDir);
    const manager = makeManager(store, path.join(scenariosDir, 'hello.json'));
    const slug = 'keep-worktree';
    const checkout = worktreePath(repoDir, slug);
    const ignoredFile = path.join(checkout, 'startup-local.txt');
    vi.spyOn(store, 'put').mockImplementationOnce(async () => {
      await fs.writeFile(ignoredFile, 'local content');
      throw new Error('Session storage unavailable');
    });

    await expect(manager.create({ repo: repoDir, choice: { kind: 'worktree', slug }, team: agyTeam, prompt: 'Hello' }))
      .rejects.toThrow(`Review worktree path "${checkout}" and branch "ai/${slug}".`);
    expect(await fs.readFile(ignoredFile, 'utf8')).toBe('local content');
    expect(await store.list()).toEqual([expect.objectContaining({
      checkout: expect.objectContaining({ path: checkout, branch: `ai/${slug}` }),
      status: 'error',
      acpSessionId: null,
    })]);
  });

  it('rejects create on a missing, disabled, other-backend or model-limited subscription', async () => {
    subscriptions = [
      subscription({ preLaunchCommand: 'log-pre-launch default' }),
      subscription({ id: 'codex-off', name: 'Codex · Off', isDefault: false, enabled: false }),
      subscription({ id: 'codex-sonnet', name: 'Codex · Sonnet', isDefault: false, models: ['sonnet'] }),
      agySubscription,
    ];
    const store = await SessionStore.open(dataDir);
    const manager = makeManager(store, path.join(scenariosDir, 'hello.json'));
    const createOn = (subscriptionId: string) =>
      manager.create({
        repo: repoDir,
        choice: { kind: 'worktree' },
        team: { ...codexTeam, coordinator: { ...codexTeam.coordinator, subscriptionId } },
        prompt: 'Hello',
      });

    await expect(createOn('codex-nope')).rejects.toThrow('Subscription not found: codex-nope');
    await expect(createOn('codex-off')).rejects.toThrow('Subscription "Codex · Off" is disabled');
    await expect(createOn('agy')).rejects.toThrow('Subscription "Antigravity" is not a codex subscription');
    await expect(createOn('codex-sonnet')).rejects.toThrow('Model "sol" is not enabled for Codex · Sonnet');

    expect(await store.list()).toEqual([]);
    expect(await readLines(preLaunchLogFile)).toEqual([]);
    const { stdout } = await execFileAsync('git', ['worktree', 'list'], { cwd: repoDir, shell: false });
    expect(stdout.trim().split('\n')).toHaveLength(1);
  });

  it('rejects named routes on the selected older CLI before worktree, pre-launch or session writes', async () => {
    const oldHome = path.join(tempDir, 'old-cli');
    const probeLog = path.join(oldHome, 'probe');
    await fs.mkdir(path.join(oldHome, 'bin'), { recursive: true });
    await fs.writeFile(path.join(oldHome, 'bin', 'impl'), [
      '#!/bin/sh',
      'printf "%s\\n" "$*" > "$(dirname "$0")/../probe"',
      `printf "%s\\n" '{"schema":1,"implementerRoutes":0}'`,
    ].join('\n') + '\n', { mode: 0o755 });
    subscriptions = [subscription({ preLaunchCommand: 'log-pre-launch primary' }), agySubscription];
    const store = await SessionStore.open(dataDir);
    const manager = makeManager(store, path.join(scenariosDir, 'hello.json'), { aiHome: oldHome });
    const team: Team = { ...codexTeam, implementers: [{ backend: 'agy', subscriptionId: 'agy', maxEffort: null }] };
    await expect(manager.create({ repo: repoDir, choice: { kind: 'worktree', slug: 'forbidden' }, team, prompt: 'Hello' }))
      .rejects.toThrow('Update the ai-orchestrator CLI to use named implementer subscriptions.');
    expect(await readLines(probeLog)).toEqual(['capabilities --json']);
    expect(await store.list()).toEqual([]);
    expect(await readLines(preLaunchLogFile)).toEqual([]);
    const { stdout } = await execFileAsync('git', ['worktree', 'list'], { cwd: repoDir, shell: false });
    expect(stdout.trim().split('\n')).toHaveLength(1);
  });

  it('validates named team identity at create and reopen and describes the exact routes to the coordinator', async () => {
    const personal = subscription({ preLaunchCommand: null });
    const work = subscription({
      id: 'codex-work', name: 'Codex · Work', isDefault: false,
      preLaunchCommand: 'log-pre-launch work', env: { CODEX_HOME: '~/.codex-work', COORDINATOR_SECRET_TEST: 'named-role-secret-fixture' },
    });
    subscriptions = [personal, work, agySubscription, { ...agySubscription, id: 'agy-secondary' }];
    const store = await SessionStore.open(dataDir);
    const manager = makeManager(store, path.join(scenariosDir, 'hello.json'));
    const team: Team = {
      ...codexTeam,
      coordinator: { ...codexTeam.coordinator, subscriptionId: 'codex-work' },
      implementers: [
        { backend: 'codex', subscriptionId: 'codex-work', maxEffort: 'medium', allowFixed: true },
        { backend: 'opencode', maxEffort: 'high' },
        { backend: 'codex', subscriptionId: 'codex', maxEffort: null },
      ],
    };
    const create = (implementers: Team['implementers']) =>
      manager.create({ repo: repoDir, choice: { kind: 'current' }, team: { ...team, implementers }, prompt: 'Hello' });
    await expect(create([{ backend: 'codex', subscriptionId: 'unknown', maxEffort: null }]))
      .rejects.toThrow('Implementer subscription "unknown" is missing');
    await expect(create([{ backend: 'agy', subscriptionId: 'agy-secondary', maxEffort: null }]))
      .rejects.toThrow('Antigravity uses its current login');
    expect(await readLines(preLaunchLogFile)).toEqual([]);

    const session = await create(team.implementers);
    await waitForStatus(manager, store, session.id, 'idle');
    expect(session.team).toEqual(team);
    const created = (await collectEvents(new EventLog(store.eventLogPath(session.id))))
      .find(event => event.dir === 'out' && isRecord(event.payload) && event.payload.method === 'session/new');
    const payload = JSON.stringify(created?.payload);
    expect(payload).toContain('coordinator of this session: codex@codex-work');
    expect(payload).toContain('Implementers, in order: codex@codex-work, opencode, codex@codex.');
    expect(payload).toContain('Effort limits: codex@codex-work:medium+fixed, opencode:high.');
    expect(payload).not.toContain('named-role-secret-fixture');
    expect(payload).not.toContain('Agent tool subagents');

    await manager.close(session.id);
    subscriptions = [{ ...personal, enabled: false }, work, agySubscription];
    const beforeOpen = await store.get(session.id);
    await expect(manager.open(session.id)).rejects.toThrow('Implementer subscription "codex" is disabled');
    expect(await store.get(session.id)).toEqual(beforeOpen);
    expect((await readLines(preLaunchLogFile)).map(line => line.split(' ')[0])).toEqual(['work']);
  });

  it('reopens a legacy session on subscription codex and never reopens a deleted subscription', async () => {
    const legacy = subscription({ isDefault: false, preLaunchCommand: 'log-pre-launch legacy' });
    const work = subscription({
      id: 'codex-work',
      name: 'Codex · Work',
      env: { CODEX_HOME: '~/.codex-work' },
      preLaunchCommand: 'log-pre-launch work',
    });
    subscriptions = [legacy, work, agySubscription];

    const store1 = await SessionStore.open(dataDir);
    const manager1 = makeManager(store1, path.join(scenariosDir, 'hello.json'));
    const created = await manager1.create({
      repo: repoDir,
      choice: { kind: 'current' },
      team: { ...codexTeam, coordinator: { ...codexTeam.coordinator, subscriptionId: 'codex' } },
      prompt: 'Hello',
    });
    await waitForStatus(manager1, store1, created.id, 'idle');
    await manager1.closeAll();

    const stored = await store1.get(created.id);
    if (!stored) {
      throw new Error('stored session missing');
    }
    const legacyCoordinator = { ...stored.team.coordinator };
    delete legacyCoordinator.subscriptionId;
    await store1.put({ ...stored, team: { ...stored.team, coordinator: legacyCoordinator } });

    const store2 = await SessionStore.open(dataDir);
    const manager2 = makeManager(store2, path.join(scenariosDir, 'hello.json'));
    expect(await manager2.getSessionSubscriptionId(created.id)).toBe('codex');
    await manager2.open(created.id);
    expect((await readLines(preLaunchLogFile)).map((line) => line.split(' ')[0])).toEqual(['legacy', 'legacy']);
    await manager2.closeAll();

    const reopened = await store2.get(created.id);
    if (!reopened) {
      throw new Error('reopened session missing');
    }
    await store2.put({
      ...reopened,
      team: { ...reopened.team, coordinator: { ...reopened.team.coordinator, subscriptionId: 'codex-gone' } },
    });

    const store3 = await SessionStore.open(dataDir);
    const manager3 = makeManager(store3, path.join(scenariosDir, 'hello.json'));
    expect(await manager3.getSessionSubscriptionId(created.id)).toBeNull();
    await expect(manager3.open(created.id)).rejects.toThrow(
      'Subscription "codex-gone" was deleted. This session cannot reopen.',
    );
    expect((await readLines(preLaunchLogFile)).map((line) => line.split(' ')[0])).toEqual(['legacy', 'legacy']);
  });

  it('never reopens a legacy session on the backend default when its legacy subscription is gone', async () => {
    const legacy = subscription({ isDefault: false, preLaunchCommand: null });
    const work = subscription({
      id: 'codex-work',
      name: 'Codex · Work',
      env: { CODEX_HOME: '~/.codex-work' },
      preLaunchCommand: 'log-pre-launch work',
    });
    subscriptions = [legacy, work, agySubscription];

    const store1 = await SessionStore.open(dataDir);
    const manager1 = makeManager(store1, path.join(scenariosDir, 'hello.json'));
    const created = await manager1.create({
      repo: repoDir,
      choice: { kind: 'current' },
      team: { ...codexTeam, coordinator: { ...codexTeam.coordinator, subscriptionId: 'codex' } },
      prompt: 'Hello',
    });
    await waitForStatus(manager1, store1, created.id, 'idle');
    await manager1.closeAll();

    const stored = await store1.get(created.id);
    if (!stored) {
      throw new Error('stored session missing');
    }
    const legacyCoordinator = { ...stored.team.coordinator };
    delete legacyCoordinator.subscriptionId;
    await store1.put({ ...stored, team: { ...stored.team, coordinator: legacyCoordinator } });
    subscriptions = [work, agySubscription];

    const store2 = await SessionStore.open(dataDir);
    const manager2 = makeManager(store2, path.join(scenariosDir, 'hello.json'));
    expect(await manager2.getSessionSubscriptionId(created.id)).toBeNull();
    await expect(manager2.open(created.id)).rejects.toThrow(
      'No subscription with id "codex". Add it back in Settings to reopen this session.',
    );
    expect(await readLines(preLaunchLogFile)).toEqual([]);
  });

  it('waits for an in-flight open on closeAll and leaves the session idle', async () => {
    const store1 = await SessionStore.open(dataDir);
    const manager1 = makeManager(store1, path.join(scenariosDir, 'hello.json'));
    const created = await manager1.create({
      repo: repoDir,
      choice: { kind: 'current' },
      team: agyTeam,
      prompt: 'Hello',
    });
    await waitForStatus(manager1, store1, created.id, 'idle');
    await manager1.closeAll();

    let releaseSubscriptions!: () => void;
    const subscriptionsGate = new Promise<void>((resolve) => {
      releaseSubscriptions = resolve;
    });
    let subscriptionsRequested!: () => void;
    const subscriptionsRequestedGate = new Promise<void>((resolve) => {
      subscriptionsRequested = resolve;
    });
    const store2 = await SessionStore.open(dataDir);
    const manager2 = new SessionManager({
      store: store2,
      aiHome,
      getPath: async () => `${binDir}${path.delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`,
      getRoots: async () => [tempDir],
      baseEnv: { ...process.env, AI_ORCHESTRATOR_FAKE_AGENT: path.join(scenariosDir, 'hello.json') },
      getSubscriptions: async () => {
        subscriptionsRequested();
        await subscriptionsGate;
        return subscriptions;
      },
    });
    managers.push(manager2);

    const opening = manager2.open(created.id);
    const openResult = opening.then(
      () => 'opened',
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    await subscriptionsRequestedGate;
    let closed = false;
    const closing = manager2.closeAll().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(closed).toBe(false);

    releaseSubscriptions();
    await closing;
    expect(await openResult).toBe('Session was closed while opening');
    expect((await store2.get(created.id))?.status).toBe('idle');
    await expect(manager2.open(created.id)).rejects.toThrow('The app is shutting down');
  });

  it('open after restart calls session/load and does not duplicate replayed events', async () => {
    const replayScenario = path.join(tempDir, 'replay-scenario.json');
    await fs.writeFile(
      replayScenario,
      JSON.stringify({
        steps: [
          {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Replayed history line' },
              messageId: 'msg_replay_1',
            },
          },
          { expect: 'prompt' },
          {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Live turn reply' },
              messageId: 'msg_live_1',
            },
          },
          { stop: 'end_turn' },
        ],
      }),
      'utf8',
    );

    const store1 = await SessionStore.open(dataDir);
    const manager1 = makeManager(store1, replayScenario);
    const done1 = new Promise<string>((resolve) => {
      const unsub = manager1.subscribe((event) => {
        if (event.type === 'session.updated' && event.session.status === 'idle') {
          unsub();
          resolve(event.session.id);
        }
      });
    });

    const created = await manager1.create({
      repo: repoDir,
      choice: { kind: 'current' },
      team: codexTeam,
      prompt: 'First prompt without session_info_update',
    });
    expect(await done1).toBe(created.id);
    await manager1.closeAll();

    const beforeEvents = await collectEvents(new EventLog(store1.eventLogPath(created.id)));
    const updateCountBefore = beforeEvents.filter((e) => e.dir === 'in' && e.kind === 'session/update').length;
    expect(updateCountBefore).toBe(2);

    const store2 = await SessionStore.open(dataDir);
    const manager2 = makeManager(store2, replayScenario);
    const reopened = await manager2.open(created.id);
    expect(reopened.status).toBe('idle');

    const afterEvents = await collectEvents(new EventLog(store2.eventLogPath(created.id)));
    const updateCountAfter = afterEvents.filter((e) => e.dir === 'in' && e.kind === 'session/update').length;
    expect(updateCountAfter).toBe(updateCountBefore);

    const loadMsg = afterEvents.find(
      (e) => e.dir === 'out' && e.kind === 'session/load',
    )?.payload as Record<string, unknown>;
    expect(loadMsg).toBeDefined();
    expect(loadMsg.params).toMatchObject({
      sessionId: created.acpSessionId,
      cwd: repoDir,
    });

    const loadSeq = afterEvents.find((e) => e.dir === 'out' && e.kind === 'session/load')?.seq ?? 0;
    const setModeAfterLoad = afterEvents.find(
      (e) => e.seq > loadSeq && e.dir === 'out' && e.kind === 'session/set_mode',
    )?.payload as Record<string, unknown>;
    expect(setModeAfterLoad?.params).toMatchObject({ modeId: 'agent' });
  });

  it('passes the physical app settings directory to CLI and named session subprocesses', async () => {
    const alias = path.join(tempDir, 'data-alias');
    const fakeHome = path.join(tempDir, 'fake-ai-home');
    await fs.symlink(dataDir, alias, 'dir');
    await fs.mkdir(path.join(fakeHome, 'bin'), { recursive: true });
    await fs.writeFile(path.join(fakeHome, 'bin', 'ai'), [
      '#!/bin/sh',
      'printf "%s" "$AI_ORCHESTRATOR_DATA_DIR" > "$(dirname "$0")/../ai-source"',
      `printf '%s' '{"schema":1,"names":[]}'`,
    ].join('\n') + '\n', { mode: 0o755 });
    await fs.writeFile(path.join(fakeHome, 'bin', 'impl'), [
      '#!/bin/sh',
      'if [ "$*" = "capabilities --json" ]; then',
      '  printf "%s" "$AI_ORCHESTRATOR_DATA_DIR" > "$(dirname "$0")/../impl-source"',
      'fi',
      'exit 2',
    ].join('\n') + '\n', { mode: 0o755 });
    const server = await startServer({
      dataDir: alias,
      aiHome: fakeHome,
      rootsFile,
      stateRoot: path.join(tempDir, 'stage-state'),
      getPath: async () => process.env.PATH ?? '/usr/bin:/bin',
      baseEnv: { ...process.env, HOME: tempDir, AI_ORCHESTRATOR_DATA_DIR: '/ignored/ambient' },
    });
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, {
      headers: { Authorization: `Bearer ${server.token}` },
    });
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      const profiles = await httpGetJson(server.port, server.token, `/api/cli/profile-names?repo=${encodeURIComponent(repoDir)}`);
      expect(profiles).toEqual({ status: 200, body: { names: [] } });

      const failed = new Promise<Extract<ServerEvent, { type: 'command.error' }>>((resolve) => {
        ws.on('message', (raw) => {
          const event = JSON.parse(raw.toString()) as ServerEvent;
          if (event.type === 'command.error' && event.requestId === 'named-probe') resolve(event);
        });
      });
      ws.send(JSON.stringify({
        type: 'session.create', requestId: 'named-probe', repo: repoDir, choice: { kind: 'current' },
        prompt: 'Verify named route capability',
        team: { ...agyTeam, implementers: [{ backend: 'agy', subscriptionId: 'agy', maxEffort: null }] },
      } satisfies ClientCommand));
      expect(await failed).toMatchObject({ message: expect.stringContaining('Update the ai-orchestrator CLI') });
      for (const file of ['ai-source', 'impl-source']) {
        expect(await fs.readFile(path.join(fakeHome, file), 'utf8')).toBe(dataDir);
      }
    } finally {
      ws.terminate();
      await server.close();
    }
  }, 10_000);

  it('tracks waiting status during permission request and routes WS commands and session HTTP endpoints', async () => {
    const testPath = `${binDir}${path.delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`;
    const server = await startServer({
      dataDir,
      aiHome,
      rootsFile,
      getPath: async () => testPath,

      baseEnv: {
        ...process.env,
        AI_ORCHESTRATOR_FAKE_AGENT: path.join(scenariosDir, 'permission.json'),
      },
    });

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, {
        headers: { Authorization: `Bearer ${server.token}` },
      });
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });

      const received: ServerEvent[] = [];
      const waitForEvent = <T extends ServerEvent['type']>(
        predicate: (event: ServerEvent) => event is Extract<ServerEvent, { type: T }>,
      ): Promise<Extract<ServerEvent, { type: T }>> => {
        const existing = received.find(predicate);
        if (existing) {
          return Promise.resolve(existing);
        }
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Timed out waiting for WS event')), 5_000);
          const onMsg = (raw: WebSocket.RawData) => {
            const parsed = JSON.parse(raw.toString('utf8')) as ServerEvent;
            if (predicate(parsed)) {
              clearTimeout(timer);
              ws.off('message', onMsg);
              resolve(parsed);
            }
          };
          ws.on('message', onMsg);
        });
      };

      ws.on('message', (raw) => {
        received.push(JSON.parse(raw.toString('utf8')) as ServerEvent);
      });

      const badCmd = { type: 'session.open', requestId: 'req-missing', sessionId: 'no-such-session' } satisfies ClientCommand;
      ws.send(JSON.stringify(badCmd));
      const errEvent = await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'command.error' }> =>
          e.type === 'command.error' && e.requestId === 'req-missing',
      );
      expect(errEvent.message).toBeTruthy();

      const createCmd: ClientCommand = {
        type: 'session.create',
        requestId: 'req-create-1',
        repo: repoDir,
        choice: { kind: 'current' },
        team: codexTeam,
        prompt: 'Run echo recorded',
      };
      ws.send(JSON.stringify(createCmd));

      const permReq = await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'permission.request' }> => e.type === 'permission.request',
      );
      const waitingEvent = await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.session.id === permReq.sessionId && e.session.status === 'waiting',
      );
      expect(waitingEvent.session.status).toBe('waiting');

      const answerCmd: ClientCommand = {
        type: 'permission.answer',
        requestId: 'req-perm-1',
        sessionId: permReq.sessionId,
        permissionId: permReq.permissionId,
        optionId: 'allow',
      };
      ws.send(JSON.stringify(answerCmd));

      await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.session.id === permReq.sessionId && e.session.status === 'idle',
      );

      const sessionsRes = await httpGetJson(server.port, server.token, '/api/sessions');
      expect(sessionsRes.status).toBe(200);
      expect(Array.isArray(sessionsRes.body)).toBe(true);
      expect((sessionsRes.body as Array<{ id: string }>).map((s) => s.id)).toEqual([permReq.sessionId]);

      const allEventsRes = await httpGetJson(server.port, server.token, `/api/sessions/${permReq.sessionId}/events`);
      expect(allEventsRes.status).toBe(200);
      const allEvents = allEventsRes.body as LoggedEvent[];
      expect(allEvents.length).toBeGreaterThan(3);

      const tailRes = await httpGetJson(
        server.port,
        server.token,
        `/api/sessions/${permReq.sessionId}/events?after=${allEvents[1]?.seq ?? 1}`,
      );
      expect(tailRes.status).toBe(200);
      const tailEvents = tailRes.body as LoggedEvent[];
      expect(tailEvents.every((e) => e.seq > (allEvents[1]?.seq ?? 1))).toBe(true);

      const missingEventsRes = await httpGetJson(server.port, server.token, '/api/sessions/no-such-id/events');
      expect(missingEventsRes.status).toBe(404);

      ws.close();
    } finally {
      await server.close();
    }
  });

  it('supports cancel, close to idle without disconnected, and error status on startup failure', async () => {
    const slowScenario = path.join(tempDir, 'slow.json');
    await fs.writeFile(
      slowScenario,
      JSON.stringify({
        steps: [
          { expect: 'prompt' },
          {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Working...' },
            },
          },
          { waitMs: 5000 },
          { stop: 'end_turn' },
        ],
      }),
      'utf8',
    );

    const store = await SessionStore.open(dataDir);
    const manager = makeManager(store, slowScenario);

    const firstChunk = new Promise<void>((resolve) => {
      const unsub = manager.subscribe((event) => {
        if (event.type === 'session.event' && event.event.dir === 'in' && event.event.kind === 'session/update') {
          unsub();
          resolve();
        }
      });
    });

    const session = await manager.create({
      repo: repoDir,
      choice: { kind: 'current' },
      team: codexTeam,
      prompt: 'Start slow work',
    });
    await firstChunk;
    await manager.cancel(session.id);
    await waitForStatus(manager, store, session.id, 'idle');

    const seenAfterCancel: SessionStatus[] = [];
    manager.subscribe((event) => {
      if (event.type === 'session.updated' && event.session.id === session.id) {
        seenAfterCancel.push(event.session.status);
      }
    });
    await manager.close(session.id);
    expect(seenAfterCancel).not.toContain('disconnected');
    expect((await store.get(session.id))?.status).toBe('idle');

    const brokenManager = makeManager(store, path.join(tempDir, 'missing-scenario.json'));
    await expect(
      brokenManager.create({
        repo: repoDir,
        choice: { kind: 'current' },
        team: codexTeam,
        prompt: 'Will fail on startup',
      }),
    ).rejects.toThrow();

    const allSessions = await store.list();
    const failed = allSessions.find((s) => s.title === 'Will fail on startup');
    expect(failed?.status).toBe('error');
  });
  it('refuses to open an idle session whose checkout is held by a live session', async () => {
    const store = await SessionStore.open(dataDir);
    const manager = makeManager(store, path.join(scenariosDir, 'permission.json'));

    const closed = await manager.create({
      repo: repoDir,
      choice: { kind: 'current' },
      team: agyTeam,
      prompt: 'Older session',
    });
    await waitForStatus(manager, store, closed.id, 'waiting');
    await manager.close(closed.id);
    await waitForStatus(manager, store, closed.id, 'idle');

    const holder = await manager.create({
      repo: repoDir,
      choice: { kind: 'current' },
      team: agyTeam,
      prompt: 'Holder session',
    });
    await waitForStatus(manager, store, holder.id, 'waiting');
    const eventsBefore = await collectEvents(new EventLog(store.eventLogPath(closed.id)));

    await expect(manager.open(closed.id)).rejects.toThrow('Checkout is already in use by live session "Holder session"');

    const eventsAfter = await collectEvents(new EventLog(store.eventLogPath(closed.id)));
    expect(eventsAfter).toHaveLength(eventsBefore.length);
    expect((await store.get(closed.id))?.status).toBe('idle');
  });

  it('admits only one follow-up turn from idle sessions on the same checkout', async () => {
    const scenarioPath = path.join(tempDir, 'follow-up-permission.json');
    const permissionScenario = JSON.parse(await fs.readFile(path.join(scenariosDir, 'permission.json'), 'utf8'));
    await fs.writeFile(scenarioPath, JSON.stringify({
      steps: [{ expect: 'prompt' }, { stop: 'end_turn' }, ...permissionScenario.steps],
    }));
    const store = await SessionStore.open(dataDir);
    const manager = makeManager(store, scenarioPath);
    const first = await manager.create({ repo: repoDir, choice: { kind: 'current' }, team: agyTeam, prompt: 'First session' });
    await waitForStatus(manager, store, first.id, 'idle');

    const alias = path.join(tempDir, 'repo-alias');
    await fs.symlink(repoDir, alias, 'dir');
    const second = await manager.create({ repo: alias, choice: { kind: 'current' }, team: agyTeam, prompt: 'Second session' });
    await waitForStatus(manager, store, second.id, 'idle');

    const firstTurn = manager.prompt(first.id, 'Keep the first turn active');
    await Promise.race([firstTurn, waitForStatus(manager, store, first.id, 'waiting')]);
    const overlappingTurn = manager.prompt(second.id, 'Overlapping turn');
    await expect(Promise.race([
      overlappingTurn,
      waitForStatus(manager, store, second.id, 'waiting'),
    ])).rejects.toThrow('Checkout is already in use by live session "First session"');
    expect((await store.get(second.id))?.status).toBe('idle');

    await manager.cancel(first.id);
    await firstTurn;
    const secondTurn = manager.prompt(second.id, 'Try the second session again');
    await Promise.race([secondTurn, waitForStatus(manager, store, second.id, 'waiting')]);
    await manager.cancel(second.id);
    await secondTurn;
    expect((await store.get(second.id))?.status).toBe('idle');
  });

  it('claims checkout ownership before asynchronous session-open preparation', async () => {
    const store = await SessionStore.open(dataDir);
    const scenarioPath = path.join(scenariosDir, 'hello.json');
    const initialManager = makeManager(store, scenarioPath);
    const first = await initialManager.create({ repo: repoDir, choice: { kind: 'current' }, team: agyTeam, prompt: 'First session' });
    await waitForStatus(initialManager, store, first.id, 'idle');
    const second = await initialManager.create({ repo: repoDir, choice: { kind: 'current' }, team: agyTeam, prompt: 'Second session' });
    await waitForStatus(initialManager, store, second.id, 'idle');
    await initialManager.closeAll();
    const alias = path.join(tempDir, 'legacy-checkout-path');
    await fs.symlink(repoDir, alias, 'dir');
    const savedSecond = (await store.get(second.id))!;
    await store.put({ ...savedSecond, checkout: { ...savedSecond.checkout, path: alias } });

    const manager = makeManager(store, scenarioPath);
    let observed!: () => void;
    let release!: () => void;
    const preparingHistory = new Promise<void>((resolve) => { observed = resolve; });
    const allowPreparation = new Promise<void>((resolve) => { release = resolve; });
    const openHistory = EventLog.open;
    const openSpy = vi.spyOn(EventLog, 'open').mockImplementation(async (...args) => {
      if (args[0] === store.eventLogPath(first.id)) {
        observed();
        await allowPreparation;
      }
      return openHistory(...args);
    });
    const firstOpen = manager.open(first.id);
    try {
      await preparingHistory;
      await expect(manager.open(second.id)).rejects.toThrow(/Checkout is already in use by live session/);
    } finally {
      release();
      openSpy.mockRestore();
      await firstOpen;
    }
    expect(await manager.open(second.id)).toMatchObject({ status: 'idle', checkout: { path: alias } });
    const events = await collectEvents(new EventLog(store.eventLogPath(second.id)));
    expect(events.find((event) => event.dir === 'out' && event.kind === 'session/load')?.payload)
      .toMatchObject({ params: { cwd: alias } });
  });

  it('sends backend-specific ACP mode ids on create for accept-edits on codex and agy', async () => {
    const store = await SessionStore.open(dataDir);
    const manager = makeManager(store, path.join(scenariosDir, 'hello.json'));

    const codexAcceptEdits: Team = {
      ...codexTeam,
      coordinator: { ...codexTeam.coordinator, mode: 'accept-edits' },
    };
    const agyAcceptEdits: Team = {
      ...agyTeam,
      coordinator: { ...agyTeam.coordinator, mode: 'accept-edits' },
    };

    const codexSession = await manager.create({
      repo: repoDir,
      choice: { kind: 'current' },
      team: codexAcceptEdits,
      prompt: 'Codex accept edits',
    });
    await waitForStatus(manager, store, codexSession.id, 'idle');
    expect(codexSession.mode).toBe('accept-edits');
    expect((await store.get(codexSession.id))?.mode).toBe('accept-edits');

    const codexEvents = await collectEvents(new EventLog(store.eventLogPath(codexSession.id)));
    const codexSetMode = codexEvents.find((e) => e.dir === 'out' && e.kind === 'session/set_mode')
      ?.payload as Record<string, unknown>;
    expect(codexSetMode?.params).toMatchObject({ modeId: 'workspace-write' });

    const agySession = await manager.create({
      repo: repoDir,
      choice: { kind: 'current' },
      team: agyAcceptEdits,
      prompt: 'Agy accept edits',
    });
    await waitForStatus(manager, store, agySession.id, 'idle');
    expect(agySession.mode).toBe('accept-edits');
    expect((await store.get(agySession.id))?.mode).toBe('accept-edits');

    const agyEvents = await collectEvents(new EventLog(store.eventLogPath(agySession.id)));
    const agySetMode = agyEvents.find((e) => e.dir === 'out' && e.kind === 'session/set_mode')
      ?.payload as Record<string, unknown>;
    expect(agySetMode?.params).toMatchObject({ modeId: 'accept-edits' });
  });

  it('switches mode on a live session, persists it on a closed session, and applies it on reopen', async () => {
    const store = await SessionStore.open(dataDir);
    const manager = makeManager(store, path.join(scenariosDir, 'hello.json'));

    const session = await manager.create({
      repo: repoDir,
      choice: { kind: 'current' },
      team: codexTeam,
      prompt: 'Live mode switch test',
    });
    await waitForStatus(manager, store, session.id, 'idle');

    const seenEvents: ServerEvent[] = [];
    const unsub = manager.subscribe((event) => {
      seenEvents.push(event);
    });

    await expect(manager.setMode(session.id, 'bypassPermissions' as CoordinatorMode)).rejects.toThrow();

    const liveUpdated = await manager.setMode(session.id, 'accept-edits');
    expect(liveUpdated.mode).toBe('accept-edits');
    expect((await store.get(session.id))?.mode).toBe('accept-edits');

    const liveModeAppEvent = seenEvents.find(
      (e) => e.type === 'session.event' && e.sessionId === session.id && e.event.dir === 'app' && e.event.kind === 'mode',
    );
    expect(liveModeAppEvent).toMatchObject({
      type: 'session.event',
      sessionId: session.id,
      event: { dir: 'app', kind: 'mode', payload: { mode: 'accept-edits', source: 'user' } },
    });
    expect(
      seenEvents.some((e) => e.type === 'session.updated' && e.session.id === session.id && e.session.mode === 'accept-edits'),
    ).toBe(true);

    const eventsAfterLive = (await manager.readEvents(session.id)) ?? [];
    const liveSetModeMsgs = eventsAfterLive
      .filter((e) => e.dir === 'out' && e.kind === 'session/set_mode')
      .map((e) => (e.payload as Record<string, unknown>).params);
    expect(liveSetModeMsgs).toHaveLength(2);
    expect(liveSetModeMsgs[0]).toMatchObject({ modeId: 'agent' });
    expect(liveSetModeMsgs[1]).toMatchObject({ modeId: 'workspace-write' });

    await manager.close(session.id);
    seenEvents.length = 0;

    const closedUpdated = await manager.setMode(session.id, 'default');
    expect(closedUpdated.mode).toBe('default');
    expect((await store.get(session.id))?.mode).toBe('default');
    expect(
      seenEvents.some(
        (e) =>
          e.type === 'session.event' &&
          e.sessionId === session.id &&
          e.event.dir === 'app' &&
          e.event.kind === 'mode' &&
          isRecord(e.event.payload) &&
          e.event.payload.mode === 'default' &&
          e.event.payload.source === 'user' &&
          e.event.payload.deferred === true,
      ),
    ).toBe(true);
    expect(
      seenEvents.some((e) => e.type === 'session.updated' && e.session.id === session.id && e.session.mode === 'default'),
    ).toBe(true);

    const eventsWhileClosed = (await manager.readEvents(session.id)) ?? [];
    const setModeCountWhileClosed = eventsWhileClosed.filter(
      (e) => e.dir === 'out' && e.kind === 'session/set_mode',
    ).length;
    expect(setModeCountWhileClosed).toBe(2);

    unsub();

    const reopened = await manager.open(session.id);
    expect(reopened.mode).toBe('default');

    const eventsAfterOpen = (await manager.readEvents(session.id)) ?? [];
    const loadSeq = eventsAfterOpen.find((e) => e.dir === 'out' && e.kind === 'session/load')?.seq ?? 0;
    const setModeAfterOpen = eventsAfterOpen.find(
      (e) => e.seq > loadSeq && e.dir === 'out' && e.kind === 'session/set_mode',
    )?.payload as Record<string, unknown>;
    expect(setModeAfterOpen?.params).toMatchObject({ modeId: 'read-only' });
  });

  it('updates meta mode on agent current_mode_update and ignores unmapped modes like bypassPermissions', async () => {
    const modeScenario = path.join(tempDir, 'agent-mode-update.json');
    await fs.writeFile(
      modeScenario,
      JSON.stringify({
        steps: [
          { expect: 'prompt' },
          {
            update: {
              sessionUpdate: 'current_mode_update',
              currentModeId: 'workspace-write',
            },
          },
          {
            update: {
              sessionUpdate: 'current_mode_update',
              currentModeId: 'bypassPermissions',
            },
          },
          { stop: 'end_turn' },
        ],
      }),
      'utf8',
    );

    const store = await SessionStore.open(dataDir);
    const manager = makeManager(store, modeScenario);

    const seenEvents: ServerEvent[] = [];
    manager.subscribe((event) => {
      seenEvents.push(event);
    });

    const session = await manager.create({
      repo: repoDir,
      choice: { kind: 'current' },
      team: codexTeam,
      prompt: 'Trigger agent mode updates',
    });
    await waitForStatus(manager, store, session.id, 'idle');

    const stored = await store.get(session.id);
    expect(stored?.mode).toBe('accept-edits');

    const allEvents = await collectEvents(new EventLog(store.eventLogPath(session.id)));
    const modeAppEvents = allEvents.filter((e) => e.dir === 'app' && e.kind === 'mode');
    expect(modeAppEvents).toHaveLength(1);
    expect(modeAppEvents[0]?.payload).toEqual({ mode: 'accept-edits', source: 'agent' });

    const modeUpdatedEvents = seenEvents.filter(
      (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
        e.type === 'session.updated' && e.session.id === session.id && e.session.mode === 'accept-edits',
    );
    expect(modeUpdatedEvents.length).toBeGreaterThan(0);
  });

  it('dispatches session.setMode over WS through startServer', async () => {
    const testPath = `${binDir}${path.delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`;
    const server = await startServer({
      dataDir,
      aiHome,
      rootsFile,
      getPath: async () => testPath,

      baseEnv: {
        ...process.env,
        AI_ORCHESTRATOR_FAKE_AGENT: path.join(scenariosDir, 'hello.json'),
      },
    });
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, {
        headers: { Authorization: `Bearer ${server.token}` },
      });
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });

      const received: ServerEvent[] = [];
      const waitForEvent = <T extends ServerEvent['type']>(
        predicate: (event: ServerEvent) => event is Extract<ServerEvent, { type: T }>,
      ): Promise<Extract<ServerEvent, { type: T }>> => {
        const existing = received.find(predicate);
        if (existing) {
          return Promise.resolve(existing);
        }
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Timed out waiting for WS event')), 5_000);
          const onMsg = (raw: WebSocket.RawData) => {
            const parsed = JSON.parse(raw.toString('utf8')) as ServerEvent;
            if (predicate(parsed)) {
              clearTimeout(timer);
              ws.off('message', onMsg);
              resolve(parsed);
            }
          };
          ws.on('message', onMsg);
        });
      };

      ws.on('message', (raw) => {
        received.push(JSON.parse(raw.toString('utf8')) as ServerEvent);
      });

      const createCmd: ClientCommand = {
        type: 'session.create',
        requestId: 'req-ws-mode-create',
        repo: repoDir,
        choice: { kind: 'current' },
        team: codexTeam,
        prompt: 'Hello WS mode',
      };
      ws.send(JSON.stringify(createCmd));

      const created = await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.requestId === 'req-ws-mode-create',
      );
      await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.session.id === created.session.id && e.session.status === 'idle',
      );

      const setModeCmd: ClientCommand = {
        type: 'session.setMode',
        requestId: 'req-ws-mode-set',
        sessionId: created.session.id,
        mode: 'default',
      };
      ws.send(JSON.stringify(setModeCmd));

      const updated = await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.session.id === created.session.id && e.session.mode === 'default',
      );
      expect(updated.session.mode).toBe('default');
      ws.close();
    } finally {
      await server.close();
    }
  });
});
