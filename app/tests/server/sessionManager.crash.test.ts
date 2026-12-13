import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventLog } from '../../server/sessions/eventLog.js';
import { SessionManager } from '../../server/sessions/sessionManager.js';
import { SessionStore } from '../../server/sessions/sessionStore.js';
import { seedSubscriptions } from '../../server/subscriptions/seed.js';
import type { LoggedEvent, SessionStatus, Team } from '../../shared/types.js';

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

async function collectEvents(log: EventLog): Promise<LoggedEvent[]> {
  const result: LoggedEvent[] = [];
  for await (const item of log.read()) {
    result.push(item);
  }
  return result;
}

describe('SessionManager crash recovery', () => {
  let tempDir: string;
  let dataDir: string;
  let repoDir: string;
  let binDir: string;
  let managers: SessionManager[];

  const team: Team = {
    coordinator: { backend: 'agy', model: 'neon', effort: 'high', mode: 'auto' },
    implementers: [{ backend: 'opencode', maxEffort: 'high' }],
  };

  beforeEach(async () => {
    managers = [];
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-crash-')));
    dataDir = path.join(tempDir, 'data');
    repoDir = path.join(tempDir, 'repo');
    binDir = path.join(tempDir, 'bin');
    await fs.mkdir(dataDir, { recursive: true });
    await fs.mkdir(binDir, { recursive: true });
    await initGitRepo(repoDir, 'main');

  });

  afterEach(async () => {
    for (const manager of managers) {
      await manager.closeAll();
    }
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('marks session disconnected with stderr tail on mid-turn crash and reconnects with session/load', async () => {
    let scenarioPath = path.join(scenariosDir, 'crash.json');
    const store = await SessionStore.open(dataDir);
    const testPath = `${binDir}${path.delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`;

    const manager = new SessionManager({
      store,
      aiHome,
      getPath: async () => testPath,
      getRoots: async () => [tempDir],
      baseEnv: () => ({
        ...process.env,
        AI_ORCHESTRATOR_FAKE_AGENT: scenarioPath,
      }),
      getSubscriptions: async () => seedSubscriptions(),
    });
    managers.push(manager);

    const statuses: SessionStatus[] = [];
    const disconnectedPromise = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for disconnected status')), 5_000);
      const unsub = manager.subscribe((event) => {
        if (event.type === 'session.updated') {
          if (statuses[statuses.length - 1] !== event.session.status) {
            statuses.push(event.session.status);
          }
          if (event.session.status === 'disconnected') {
            clearTimeout(timer);
            unsub();
            resolve(event.session.id);
          }
        }
      });
    });

    const created = await manager.create({
      repo: repoDir,
      choice: { kind: 'current' },
      team,
      prompt: 'Trigger a mid-turn crash',
    });
    expect(await disconnectedPromise).toBe(created.id);
    expect(statuses).toEqual(['starting', 'running', 'disconnected']);

    const storedAfterCrash = await store.get(created.id);
    expect(storedAfterCrash?.status).toBe('disconnected');

    const crashEvents = await collectEvents(new EventLog(store.eventLogPath(created.id)));
    const disconnectEvent = crashEvents.find(
      (e) => e.dir === 'app' && e.kind === 'status' && isRecord(e.payload) && e.payload.status === 'disconnected',
    );
    expect(disconnectEvent).toBeDefined();
    const disconnectPayload = disconnectEvent?.payload as Record<string, unknown>;
    expect(disconnectPayload.code).toBe(1);
    expect(Array.isArray(disconnectPayload.stderrTail)).toBe(true);
    expect((disconnectPayload.stderrTail as string[]).join('\n')).toContain('upstream connection reset');
    expect((disconnectPayload.stderrTail as string[]).join('\n')).toContain('simulated mid-turn crash');

    scenarioPath = path.join(scenariosDir, 'hello.json');
    const reconnected = await manager.open(created.id);
    expect(reconnected.status).toBe('idle');

    const afterReconnectEvents = await collectEvents(new EventLog(store.eventLogPath(created.id)));
    const loadEvent = afterReconnectEvents.find((e) => e.dir === 'out' && e.kind === 'session/load');
    expect(loadEvent).toBeDefined();
    expect((loadEvent?.payload as Record<string, unknown>).params).toMatchObject({
      sessionId: created.acpSessionId,
      cwd: repoDir,
    });

    await manager.prompt(created.id, 'Continue after reconnect');
    const storedAfterResume = await store.get(created.id);
    expect(storedAfterResume?.status).toBe('idle');
    expect(storedAfterResume?.title).toBe('Greeting');
  });
});
