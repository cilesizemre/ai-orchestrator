import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventLog } from '../../server/sessions/eventLog.js';
import { SessionStore } from '../../server/sessions/sessionStore.js';
import type { LoggedEvent, SessionMeta, SessionStatus } from '../../shared/types.js';

function makeSession(id: string, status: SessionStatus, createdAt: string): SessionMeta {
  return {
    id,
    title: `Session ${id}`,
    repo: '/tmp/repo',
    checkout: { kind: 'current', path: '/tmp/repo', branch: 'main' },
    team: {
      coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto' },
      implementers: [{ backend: 'opencode', maxEffort: 'high' }],
    },
    mode: 'auto',
    acpSessionId: `acp-${id}`,
    status,
    createdAt,
    updatedAt: createdAt,
    doneAt: null,
  };
}

async function collect(iterable: AsyncIterable<LoggedEvent>): Promise<LoggedEvent[]> {
  const result: LoggedEvent[] = [];
  for await (const item of iterable) {
    result.push(item);
  }
  return result;
}

describe('SessionStore', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-session-store-'));
  });

  afterEach(async () => {
    if (dataDir) {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it('supports put, get, list sorted newest first, and ignores missing or unsafe ids', async () => {
    const store = await SessionStore.open(dataDir);
    expect(await store.list()).toEqual([]);
    expect(await store.get('missing')).toBeNull();
    expect(await store.get('../escape')).toBeNull();

    const older = makeSession('sess-1', 'idle', '2026-11-26T10:00:00.000Z');
    const newer = makeSession('sess-2', 'idle', '2026-11-26T11:00:00.000Z');
    await store.put(older);
    await store.put(newer);

    expect(await store.get('sess-1')).toEqual(older);
    expect(await store.get('sess-2')).toEqual(newer);

    const listed = await store.list();
    expect(listed.map((s) => s.id)).toEqual(['sess-2', 'sess-1']);

    const rawFile = path.join(dataDir, 'sessions', 'sess-1', 'session.json');
    const parsed = JSON.parse(await fs.readFile(rawFile, 'utf8')) as SessionMeta;
    expect(parsed).toEqual(older);

    const entries = await fs.readdir(path.join(dataDir, 'sessions', 'sess-1'));
    expect(entries).toEqual(['session.json']);
  });

  it('rewrites running, waiting and starting statuses to idle on restart', async () => {
    const store1 = await SessionStore.open(dataDir);
    await store1.put(makeSession('s-running', 'running', '2026-11-26T10:01:00.000Z'));
    await store1.put(makeSession('s-waiting', 'waiting', '2026-11-26T10:02:00.000Z'));
    await store1.put(makeSession('s-starting', 'starting', '2026-11-26T10:03:00.000Z'));
    await store1.put(makeSession('s-idle', 'idle', '2026-11-26T10:04:00.000Z'));
    await store1.put(makeSession('s-disconnected', 'disconnected', '2026-11-26T10:05:00.000Z'));
    await store1.put(makeSession('s-error', 'error', '2026-11-26T10:06:00.000Z'));

    const store2 = await SessionStore.open(dataDir);
    expect((await store2.get('s-running'))?.status).toBe('idle');
    expect((await store2.get('s-waiting'))?.status).toBe('idle');
    expect((await store2.get('s-starting'))?.status).toBe('idle');
    expect((await store2.get('s-idle'))?.status).toBe('idle');
    expect((await store2.get('s-disconnected'))?.status).toBe('disconnected');
    expect((await store2.get('s-error'))?.status).toBe('error');

    const persisted = JSON.parse(
      await fs.readFile(path.join(dataDir, 'sessions', 's-waiting', 'session.json'), 'utf8'),
    ) as SessionMeta;
    expect(persisted.status).toBe('idle');
  });

  it('persists renamed titles alongside later queued statuses and legacy metadata', async () => {
    const store = await SessionStore.open(dataDir);
    const existing = makeSession('named', 'idle', '2026-11-26T10:00:00.000Z');
    await store.put(existing);
    expect(await store.get(existing.id)).toEqual(existing);
    await Promise.all([
      store.rename(existing.id, 'My session'),
      store.put({ ...existing, title: 'Late agent title', status: 'running' }),
    ]);
    const reopened = await SessionStore.open(dataDir);
    expect(await reopened.get(existing.id)).toMatchObject({
      status: 'idle', title: 'My session', manualTitle: true, createdAt: existing.createdAt,
    });
  });

  it('normalizes missing mode to auto or team mode and rejects invalid mode values', async () => {
    const writeRaw = async (id: string, raw: Record<string, unknown>): Promise<void> => {
      const dir = path.join(dataDir, 'sessions', id);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'session.json'), JSON.stringify(raw), 'utf8');
    };

    const base = {
      title: 'Legacy',
      repo: '/tmp/repo',
      checkout: { kind: 'current', path: '/tmp/repo', branch: 'main' },
      acpSessionId: 'acp-legacy',
      status: 'idle',
      createdAt: '2026-11-26T10:00:00.000Z',
      updatedAt: '2026-11-26T10:00:00.000Z',
    };

    await writeRaw('s-legacy', {
      ...base,
      id: 's-legacy',
      team: {
        coordinator: { backend: 'claude', model: 'opus', effort: 'high' },
        implementers: [{ backend: 'opencode', maxEffort: 'high' }],
      },
    });

    await writeRaw('s-team-mode', {
      ...base,
      id: 's-team-mode',
      createdAt: '2026-11-26T10:01:00.000Z',
      team: {
        coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'plan' },
        implementers: [{ backend: 'opencode', maxEffort: 'high' }],
      },
    });

    await writeRaw('s-bad-meta-mode', {
      ...base,
      id: 's-bad-meta-mode',
      mode: 'bypassPermissions',
      team: {
        coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto' },
        implementers: [{ backend: 'opencode', maxEffort: 'high' }],
      },
    });

    await writeRaw('s-bad-team-mode', {
      ...base,
      id: 's-bad-team-mode',
      mode: 'auto',
      team: {
        coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'bypassPermissions' },
        implementers: [{ backend: 'opencode', maxEffort: 'high' }],
      },
    });

    const store = await SessionStore.open(dataDir);

    const legacy = await store.get('s-legacy');
    expect(legacy?.mode).toBe('auto');
    expect(legacy?.team.coordinator.mode).toBe('auto');

    const fromTeam = await store.get('s-team-mode');
    expect(fromTeam?.mode).toBe('plan');
    expect(fromTeam?.team.coordinator.mode).toBe('plan');

    expect(await store.get('s-bad-meta-mode')).toBeNull();
    expect(await store.get('s-bad-team-mode')).toBeNull();

    const listed = await store.list();
    expect(listed.map((s) => s.id)).toEqual(['s-team-mode', 's-legacy']);
    expect(listed[0]?.mode).toBe('plan');
    expect(listed[1]?.mode).toBe('auto');
    expect(listed[1]?.team.coordinator.mode).toBe('auto');
  });

  it('normalizes missing doneAt to null, rejects invalid doneAt, and round-trips string doneAt', async () => {
    const writeRaw = async (id: string, raw: Record<string, unknown>): Promise<void> => {
      const dir = path.join(dataDir, 'sessions', id);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'session.json'), JSON.stringify(raw), 'utf8');
    };

    const base = {
      title: 'Done test',
      repo: '/tmp/repo',
      checkout: { kind: 'current', path: '/tmp/repo', branch: 'main' },
      team: {
        coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto' },
        implementers: [{ backend: 'opencode', maxEffort: 'high' }],
      },
      mode: 'auto',
      acpSessionId: 'acp-done',
      status: 'idle',
      createdAt: '2026-11-26T10:00:00.000Z',
      updatedAt: '2026-11-26T10:00:00.000Z',
    };

    await writeRaw('s-no-done', { ...base, id: 's-no-done' });
    await writeRaw('s-bad-done', { ...base, id: 's-bad-done', doneAt: 12345 });

    const store = await SessionStore.open(dataDir);
    expect((await store.get('s-no-done'))?.doneAt).toBeNull();
    expect(await store.get('s-bad-done')).toBeNull();

    const doneSession: SessionMeta = {
      ...makeSession('s-done-rt', 'idle', '2026-11-26T10:05:00.000Z'),
      doneAt: '2026-11-26T12:00:00.000Z',
    };
    await store.put(doneSession);
    expect(await store.get('s-done-rt')).toEqual(doneSession);
  });

  it('puts plan.json in the session directory and rejects unsafe ids', async () => {
    const store = await SessionStore.open(dataDir);
    expect(store.planPath('sess-1')).toBe(path.join(dataDir, 'sessions', 'sess-1', 'plan.json'));
    expect(() => store.planPath('../escape')).toThrow(/Invalid session id/);
  });

  it('deletes the entire session directory and rejects unsafe ids', async () => {
    const store = await SessionStore.open(dataDir);
    const meta = makeSession('s-del', 'idle', '2026-11-26T10:00:00.000Z');
    await store.put(meta);

    const log = new EventLog(store.eventLogPath('s-del'));
    log.append({ dir: 'app', kind: 'status', payload: { status: 'idle' } });

    const attachDir = store.attachmentsDir('s-del');
    await fs.mkdir(attachDir, { recursive: true });
    await fs.writeFile(path.join(attachDir, 'file.txt'), 'hello', 'utf8');

    await expect(store.delete('../escape')).rejects.toThrow(/Invalid session id/);

    await store.delete('s-del');
    expect(await store.get('s-del')).toBeNull();
    await expect(fs.stat(path.join(dataDir, 'sessions', 's-del'))).rejects.toThrow();
  });
});

describe('EventLog', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-event-log-'));
  });

  afterEach(async () => {
    if (dataDir) {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it('appends with monotonic seq and ISO timestamps, reads with after filter, and resumes seq after restart', async () => {
    const filePath = path.join(dataDir, 'sessions', 'sess-1', 'events.jsonl');
    const log1 = new EventLog(filePath);
    expect(await collect(log1.read())).toEqual([]);

    const e1 = log1.append({ dir: 'app', kind: 'status', payload: { status: 'starting' } });
    const e2 = log1.append({ dir: 'out', kind: 'initialize', payload: { method: 'initialize' } });
    const e3 = log1.append({ dir: 'in', kind: 'rpc.result', payload: { id: 0, result: {} } });

    expect(e1.seq).toBe(1);
    expect(e2.seq).toBe(2);
    expect(e3.seq).toBe(3);
    expect(Number.isNaN(Date.parse(e1.at))).toBe(false);

    expect(await collect(log1.read())).toEqual([e1, e2, e3]);
    expect(await collect(log1.read(1))).toEqual([e2, e3]);
    expect(await collect(log1.read(3))).toEqual([]);

    const log2 = new EventLog(filePath);
    const e4 = log2.append({ dir: 'app', kind: 'status', payload: { status: 'idle' } });
    expect(e4.seq).toBe(4);
    expect(await collect(log2.read(2))).toEqual([e3, e4]);
  });
});
