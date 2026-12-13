import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventLog } from '../../server/sessions/eventLog.js';
import { SessionManager } from '../../server/sessions/sessionManager.js';
import { SessionStore } from '../../server/sessions/sessionStore.js';
import type { LoggedEvent } from '../../shared/types.js';

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-event-log-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

async function collect(log: EventLog): Promise<LoggedEvent[]> {
  const events: LoggedEvent[] = [];
  for await (const event of log.read()) events.push(event);
  return events;
}

it('merges queued and committed events in reads and restores their sequence after flush', async () => {
  const logPath = path.join(root, 'session', 'events.jsonl');
  const onError = vi.fn();
  const log = await EventLog.open(logPath, onError);
  const write = fs.appendFile.bind(fs);
  let continueWrite: () => void = () => {};
  const waitForWrite = new Promise<void>((resolve) => { continueWrite = resolve; });
  const append = vi.spyOn(fs, 'appendFile').mockImplementation(async (...args) => {
    await waitForWrite;
    return write(...args);
  });
  const events = Array.from({ length: 601 }, (_, number) => log.append({
    dir: 'app',
    kind: 'test',
    payload: { text: 'Görüşme 🌊', number },
  }));
  const flushing = log.flush();

  expect((await log.page({ limit: 5 })).events).toEqual(events.slice(-5));
  expect((await log.page({ limit: 5, before: 599 })).events).toEqual(events.slice(593, 598));
  expect((await log.page({ limit: 5, after: 510 })).events).toEqual(events.slice(510, 515));
  expect(await collect(log)).toEqual(events);

  continueWrite();
  await flushing;
  expect(append).toHaveBeenCalledTimes(3);
  expect(onError).not.toHaveBeenCalled();
  const reopened = await EventLog.open(logPath, onError);
  expect(await collect(reopened)).toEqual(events);
  expect((await reopened.page({ limit: 5, before: 513 })).events).toEqual(events.slice(507, 512));
  expect(reopened.append({ dir: 'app', kind: 'test', payload: null }).seq).toBe(602);
  await reopened.flush();
});

it('retains acknowledged events in process and reports a failed disk batch without replaying it', async () => {
  const logPath = path.join(root, 'events.jsonl');
  const onError = vi.fn();
  const log = await EventLog.open(logPath, onError);
  const committed = log.append({ dir: 'app', kind: 'saved', payload: {} });
  await log.flush();

  const write = vi.spyOn(fs, 'appendFile').mockRejectedValueOnce(new Error('disk full'));
  const pending = log.append({ dir: 'app', kind: 'pending', payload: {} });
  await expect(log.flush()).rejects.toThrow('Could not write the session event log');
  await expect(log.flush()).rejects.toThrow();
  expect(write).toHaveBeenCalledTimes(1);
  expect(onError).toHaveBeenCalledTimes(1);
  expect(await collect(log)).toEqual([committed, pending]);
  expect(await collect(await EventLog.open(logPath, onError))).toEqual([committed]);
});

it('can append after a previous process left an incomplete row', async () => {
  const logPath = path.join(root, 'events.jsonl');
  const first = { seq: 1, at: '2026-11-30T00:00:00Z', dir: 'app', kind: 'saved', payload: {} };
  await fs.writeFile(logPath, JSON.stringify(first) + '\n{"seq":2');
  const log = await EventLog.open(logPath, vi.fn());
  const second = log.append({ dir: 'app', kind: 'new', payload: {} });
  await log.flush();
  expect(second.seq).toBe(2);
  expect(await collect(await EventLog.open(logPath, vi.fn()))).toEqual([first, second]);
});

it.each(['shutdown', 'delete'] as const)('drains pending writes before session %s completes', async (operation) => {
  const store = new SessionStore(root);
  const id = 'logged-session';
  const at = '2026-11-30T00:00:00Z';
  await store.put({
    id,
    title: 'Logged session',
    repo: root,
    checkout: { kind: 'current', path: root, branch: 'main' },
    team: { coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto' }, implementers: [] },
    mode: 'auto',
    acpSessionId: null,
    status: 'idle',
    createdAt: at,
    updatedAt: at,
    doneAt: null,
  });
  const manager = new SessionManager({ store, aiHome: null, getSubscriptions: async () => [] });
  await manager.readEvents(id);
  const append = fs.appendFile.bind(fs);
  let started: () => void = () => {};
  const writeStarted = new Promise<void>((resolve) => { started = resolve; });
  let release: () => void = () => {};
  const canWrite = new Promise<void>((resolve) => { release = resolve; });
  vi.spyOn(fs, 'appendFile').mockImplementation(async (...args) => {
    started();
    await canWrite;
    return append(...args);
  });

  manager.recordExternalEvent(id, 'queued', { operation });
  const lifecycle = operation === 'shutdown' ? manager.closeAll() : manager.delete(id, { removeWorktree: false });
  let finished = false;
  void lifecycle.then(() => { finished = true; });
  await writeStarted;
  try {
    expect(finished).toBe(false);
  } finally {
    release();
  }
  await lifecycle;

  const logPath = store.eventLogPath(id);
  if (operation === 'delete') {
    await expect(fs.stat(path.dirname(logPath))).rejects.toMatchObject({ code: 'ENOENT' });
  } else {
    const log = await EventLog.open(logPath, vi.fn());
    expect(await collect(log)).toEqual([expect.objectContaining({ seq: 1, kind: 'queued' })]);
  }
});

it('ignores a cold history read and event delivery whose metadata lookup outlives deletion', async () => {
  const store = new SessionStore(root);
  const id = 'deleted-during-history-lookup';
  const at = '2026-11-30T00:00:00Z';
  await store.put({
    id,
    title: 'Logged session',
    repo: root,
    checkout: { kind: 'current', path: root, branch: 'main' },
    team: { coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto' }, implementers: [] },
    mode: 'auto',
    acpSessionId: null,
    status: 'idle',
    createdAt: at,
    updatedAt: at,
    doneAt: null,
  });
  const manager = new SessionManager({ store, aiHome: null, getSubscriptions: async () => [] });
  const metadata = await store.get(id);
  let release: () => void = () => {};
  const delay = new Promise<void>((resolve) => { release = resolve; });
  vi.spyOn(store, 'get').mockImplementationOnce(async () => {
    await delay;
    return metadata;
  });
  const open = vi.spyOn(EventLog, 'open');
  manager.recordExternalEvent(id, 'stale', {});
  const pendingRead = manager.readEvents(id);
  await manager.delete(id, { removeWorktree: false });
  release();

  expect(await pendingRead).toBeNull();
  expect(open).not.toHaveBeenCalled();
  await expect(fs.stat(path.dirname(store.eventLogPath(id)))).rejects.toMatchObject({ code: 'ENOENT' });
});
