import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Activity, EventPage, LoggedEvent, SessionMeta, StageView } from '../../shared/types.js';
import { buildTimeline } from '../../web/chat/timeline.js';
import { setAuthToken } from '../../web/state/serverAuth.js';
import { useAppStore } from '../../web/state/store.js';

function session(id: string): SessionMeta {
  return {
    id,
    title: id,
    repo: '/repo',
    checkout: { kind: 'current', path: '/repo', branch: 'main' },
    team: { coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto' }, implementers: [] },
    mode: 'auto',
    acpSessionId: 'acp-' + id,
    status: 'running',
    createdAt: '2026-11-30T00:00:00Z',
    updatedAt: '2026-11-30T00:00:00Z',
    doneAt: null,
  };
}

function event(seq: number, kind: string, payload: unknown): LoggedEvent {
  return { seq, at: '2026-11-30T00:00:00Z', dir: 'app', kind, payload };
}

function page(events: LoggedEvent[], latestSeq: number, options?: Partial<EventPage>): Response {
  return Response.json({ events, latestSeq, epoch: 'same-server', hasOlder: false, hasNewer: false, ...options });
}

function stage(id: string, title: string): StageView {
  return {
    id, title, repo: '/repo', status: 'running', updatedAt: null, task: null, rounds: [], skipped: [],
    reason: null, files: [], exitCode: null, published: null,
  };
}

function activity(stages: StageView[]): Response {
  const value: Activity = { actors: [], timeline: [], files: [], cost: [], coordinatorTurns: [], warnings: [], subagents: [], stages, plan: null };
  return Response.json(value);
}

function deferredResponse() {
  let resolve: (value: Response) => void = () => {};
  const promise = new Promise<Response>((accept) => { resolve = accept; });
  return { promise, resolve };
}

beforeEach(() => {
  setAuthToken('test-auth-token');
});

afterEach(() => {
  const state = useAppStore.getState();
  for (const id of Object.keys(state.sessions)) state.removeSession(id);
  state.setConnection('disconnected');
  vi.unstubAllGlobals();
});

it('recovers an inactive session gap when a higher live sequence arrives before replay', async () => {
  const first = session('active-other');
  const second = session('previously-opened');
  const oldStage = stage('old-stage', 'Before disconnect');
  const recoveredStage = stage('recovered-stage', 'Recovered during disconnect');
  const freshStage = { ...oldStage, title: 'Latest live update' };
  const missed = event(3, 'permission.request', {
    permissionId: 'approval-in-gap',
    toolCall: { toolCallId: 'request-call', title: 'Read config' },
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
  });
  const recovery = deferredResponse();
  const staleActivity = deferredResponse();
  const refreshedActivity = deferredResponse();
  let activityReads = 0;
  const fetch = vi.fn(async (path: string) => {
    if (path === '/api/sessions/previously-opened/events?limit=500') {
      return page([event(1, 'status', { status: 'starting' }), event(2, 'stage.linked', {
        stageId: oldStage.id, toolCallId: 'stage-tool',
      })], 2);
    }
    if (path === '/api/sessions/previously-opened/events?limit=500&after=2') return recovery.promise;
    if (path === '/api/sessions/previously-opened/events?limit=500&after=4') return page([], 4);
    if (path === '/api/sessions/previously-opened/activity') {
      activityReads += 1;
      return activityReads === 1 ? staleActivity.promise : refreshedActivity.promise;
    }
    if (path === '/api/sessions/active-other/activity') return activity([]);
    return page([], 0);
  });
  vi.stubGlobal('fetch', fetch);
  const store = useAppStore.getState();
  store.setSessions([first, second]);
  store.setConnection('connected');
  await store.loadSessionEvents(second.id);
  store.upsertStage(oldStage, second.id, 'stage-tool');
  const beforeDisconnect = store.loadSessionActivity(second.id);
  store.setActiveSession(first.id);
  store.setConnection('disconnected');
  store.setConnection('connected');

  const high = event(4, 'status', { status: 'waiting' });
  store.handleServerEvent({ type: 'session.event', sessionId: second.id, event: high });
  store.handleServerEvent({
    type: 'stage.updated', sessionId: second.id, stageId: oldStage.id, stage: freshStage,
  });
  refreshedActivity.resolve(activity([oldStage, recoveredStage]));
  recovery.resolve(page([missed, high], 4));
  staleActivity.resolve(activity([oldStage]));
  await beforeDisconnect;
  await vi.waitFor(() => expect(useAppStore.getState().loadedSessions[second.id]).toBe(true));

  store.setActiveSession(second.id);
  await store.loadSessionEvents(second.id);
  const state = useAppStore.getState();
  const events = state.eventsBySession[second.id]!;
  expect(events.map((entry) => entry.seq)).toEqual([1, 2, 3, 4]);
  expect(buildTimeline(events)).toContainEqual(expect.objectContaining({
    kind: 'permission', requestId: 'approval-in-gap', state: 'pending',
  }));
  expect(state.stagesById[oldStage.id]?.title).toBe(freshStage.title);
  expect(state.stagesById[recoveredStage.id]?.title).toBe(recoveredStage.title);
  expect(state.activityBySession[second.id]?.stages).toContainEqual(freshStage);
  expect(fetch.mock.calls.map(([path]) => path)).toContain('/api/sessions/previously-opened/events?limit=500&after=2');
});

it('renders a tail while paging older history and discards a deleted session response', async () => {
  const target = session('pending-history');
  const stale = deferredResponse();
  const older = deferredResponse();
  const fetch = vi.fn(async (path: string) => {
    if (path.endsWith('/activity')) return stale.promise;
    if (path.endsWith('&before=3')) return older.promise;
    return page([event(3, 'status', { status: 'running' })], 3, { hasOlder: true });
  });
  vi.stubGlobal('fetch', fetch);
  const store = useAppStore.getState();
  store.setSessions([target]);
  store.setActiveSession(target.id);
  const history = store.loadSessionEvents(target.id);
  const summary = store.loadSessionActivity(target.id);

  await vi.waitFor(() => {
    expect(useAppStore.getState().eventsBySession[target.id]?.map((entry) => entry.seq)).toEqual([3]);
    expect(useAppStore.getState().historyStatus[target.id]).toBe('loading');
  });
  store.removeSession(target.id);
  older.resolve(page([event(1, 'status', { status: 'idle' })], 3));
  stale.resolve(activity([stage('deleted-stage', 'Old view')]));
  await Promise.all([history, summary]);

  const state = useAppStore.getState();
  expect(state.eventsBySession[target.id]).toBeUndefined();
  expect(state.activityBySession[target.id]).toBeUndefined();
  expect(state.activeSessionId).toBeNull();
  expect(state.stagesById['deleted-stage']).toBeUndefined();
});

it.each([2, 3])('replaces history when a restarted server reports sequence %s after the cached cursor', async (latestSeq) => {
  const target = session('restarted-session');
  const authoritative = deferredResponse();
  const epoch = latestSeq === 2 ? 'same-server' : 'restarted';
  const oldEvents = [
    event(1, 'kept', { text: 'Persisted' }),
    event(2, 'old-tail', { text: 'Old second event' }),
    event(3, 'old-tail', { text: 'Old third event' }),
  ];
  const replacement = event(2, 'replacement', { text: 'New second event' });
  const persisted = [oldEvents[0]!, replacement];
  const delivered = event(latestSeq + 1, 'new-live', { text: 'New generation live event' });
  if (latestSeq === 3) persisted.push(event(3, 'replacement', { text: 'New third event' }));
  let tailReads = 0;
  const fetch = vi.fn(async (path: string) => {
    if (path.endsWith('/activity')) return activity([]);
    if (path.endsWith('&after=3')) return authoritative.promise;
    if (path.endsWith('?limit=500')) {
      tailReads += 1;
      return tailReads === 1 ? page(oldEvents, 3) : page(persisted, latestSeq, { epoch });
    }
    throw new Error('Unexpected request ' + path);
  });
  vi.stubGlobal('fetch', fetch);
  const store = useAppStore.getState();
  store.setSessions([target]);
  store.setConnection('connected');
  await store.loadSessionEvents(target.id);
  store.handleServerEvent({
    type: 'session.event',
    sessionId: target.id,
    event: event(5, 'old-unflushed', { text: 'Old connection delivery' }),
  });
  store.setConnection('disconnected');
  store.setConnection('connected');
  store.handleServerEvent({ type: 'session.event', sessionId: target.id, event: delivered });
  await new Promise<void>((resolve) => setTimeout(resolve, 80));
  authoritative.resolve(page([], latestSeq, { epoch }));

  await vi.waitFor(() => expect(useAppStore.getState().loadedSessions[target.id]).toBe(true));
  expect(tailReads).toBe(2);
  expect(useAppStore.getState().eventsBySession[target.id]).toEqual([...persisted, delivered]);
});
