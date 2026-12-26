import { useMemo } from 'react';
import { create } from 'zustand';
import type { ClientCommand, ServerEvent, WorktreeResultEvent } from '../../shared/protocol.js';
import type {
  Activity,
  EventPage,
  PlanView,
  LoggedEvent,
  QuotaView,
  SessionMeta,
  Settings,
  SettingsPatch,
  StageView,
  Team,
} from '../../shared/types.js';
import type { WorkspaceAction, WorkspaceResult } from '../../shared/workspace.js';
import {
  fileToDraftAttachment,
  keepWithinUploadLimit,
  revokeDraftPreviews,
  type DraftAttachment,
} from '../chat/attachments.js';
import { wsClient, type ClientCommandPayload, type ConnectionState } from './wsClient.js';
import { apiFetch } from './serverAuth.js';

export interface SettingsSaveError {
  error: string;
}

export type SettingsSaveResult = Settings | SettingsSaveError;

export function isSettingsSaveError(result: SettingsSaveResult): result is SettingsSaveError {
  return 'error' in result;
}

async function readSaveError(response: Response): Promise<SettingsSaveError> {
  try {
    const body = (await response.json()) as { error?: unknown } | null;
    if (body && typeof body.error === 'string' && body.error.length > 0) {
      return { error: body.error };
    }
  } catch {
  }
  return { error: `Could not save settings (HTTP ${response.status}).` };
}

export const NEW_SESSION_VIEW = 'new-session';
export const CONNECTION_LOST_MESSAGE = 'The connection to the app server was lost. Check the result before you try again.';

export interface ComposerDraft {
  text: string;
  attachments: DraftAttachment[];
  attachmentError: string | null;
  pendingRequestId: string | null;
  pendingAttachmentIds: string[];
}

export const EMPTY_DRAFT: ComposerDraft = {
  text: '',
  attachments: [],
  attachmentError: null,
  pendingRequestId: null,
  pendingAttachmentIds: [],
};

function draftHasContent(draft: ComposerDraft | undefined): boolean {
  return Boolean(draft && (draft.text.trim() || draft.attachments.length > 0));
}

export interface TrackedRequest {
  type: ClientCommand['type'];
  view: string | null;
  sessionId: string | null;
  permissionId: string | null;
  launch: { team: Team; repo: string } | null;
  awaitingReply: boolean;
}

const AWAITED_COMMANDS: ReadonlySet<ClientCommand['type']> = new Set([
  'session.create',
  'session.prompt',
  'permission.answer',
  'worktree.merge',
  'worktree.remove',
  'session.markDone',
  'session.reopen',
  'session.delete',
]);

function trackRequest(payload: ClientCommandPayload, view: string | null): TrackedRequest {
  return {
    type: payload.type,
    view,
    sessionId: 'sessionId' in payload ? payload.sessionId : null,
    permissionId: payload.type === 'permission.answer' ? payload.permissionId : null,
    launch: payload.type === 'session.create' ? { team: payload.team, repo: payload.repo } : null,
    awaitingReply: AWAITED_COMMANDS.has(payload.type),
  };
}

function isWorktreeRequest(request: TrackedRequest): boolean {
  return request.type === 'worktree.merge' || request.type === 'worktree.remove';
}

function completesRequest(event: ServerEvent, request: TrackedRequest): boolean {
  switch (request.type) {
    case 'session.create':
    case 'session.prompt':
      return event.type === 'prompt.accepted';
    case 'worktree.merge':
    case 'worktree.remove':
      return event.type === 'worktree.result';
    case 'session.markDone':
    case 'session.reopen':
      return event.type === 'session.updated';
    case 'session.delete':
      return event.type === 'session.deleted';
    case 'permission.answer':
      return event.type === 'permission.resolved';
    default:
      return false;
  }
}

function eventRequestIds(event: ServerEvent, requests: Record<string, TrackedRequest>): string[] {
  if ('requestId' in event && typeof event.requestId === 'string') {
    return requests[event.requestId] ? [event.requestId] : [];
  }
  if (event.type === 'permission.resolved') {
    return Object.keys(requests).filter((id) => requests[id]!.permissionId === event.permissionId);
  }
  return [];
}

export function worktreeActionPending(
  requests: Record<string, TrackedRequest>,
  sessionId: string,
): 'merge' | 'remove' | undefined {
  for (const request of Object.values(requests)) {
    if (request.awaitingReply && request.sessionId === sessionId && isWorktreeRequest(request)) {
      return request.type === 'worktree.merge' ? 'merge' : 'remove';
    }
  }
  return undefined;
}

export function pendingPermissionAnswers(requests: Record<string, TrackedRequest>, sessionId: string): Set<string> {
  const ids = new Set<string>();
  for (const request of Object.values(requests)) {
    if (request.sessionId === sessionId && request.permissionId) ids.add(request.permissionId);
  }
  return ids;
}

interface RequestSlices {
  requests: Record<string, TrackedRequest>;
  draftByView: Record<string, ComposerDraft>;
  errorByView: Record<string, string>;
  worktreeErrorBySession: Record<string, string>;
  lastError: string | null;
}

function copyRequestSlices(state: RequestSlices): RequestSlices {
  return {
    requests: { ...state.requests },
    draftByView: { ...state.draftByView },
    errorByView: { ...state.errorByView },
    worktreeErrorBySession: { ...state.worktreeErrorBySession },
    lastError: state.lastError,
  };
}

function releaseDraft(slices: RequestSlices, view: string | null, requestId: string): ComposerDraft | null {
  const draft = view === null ? undefined : slices.draftByView[view];
  if (view === null || draft?.pendingRequestId !== requestId) return null;
  slices.draftByView[view] = { ...draft, pendingRequestId: null, pendingAttachmentIds: [] };
  return draft;
}

function failRequest(slices: RequestSlices, requestId: string, message: string): void {
  const request = slices.requests[requestId];
  if (!request) return;
  delete slices.requests[requestId];
  releaseDraft(slices, request.view, requestId);
  if (isWorktreeRequest(request) && request.sessionId) {
    slices.worktreeErrorBySession[request.sessionId] = message;
  } else if (request.view !== null) {
    slices.errorByView[request.view] = message;
  } else {
    slices.lastError = message;
  }
}

function completeRequest(slices: RequestSlices, requestId: string): void {
  const request = slices.requests[requestId];
  if (!request) return;
  slices.requests[requestId] = { ...request, awaitingReply: false };
  const draft = releaseDraft(slices, request.view, requestId);
  if (!draft || request.view === null) return;
  const sent = new Set(draft.pendingAttachmentIds);
  revokeDraftPreviews(draft.attachments.filter((item) => sent.has(item.id)));
  const added = draft.attachments.filter((item) => !sent.has(item.id));
  if (added.length === 0) delete slices.draftByView[request.view];
  else slices.draftByView[request.view] = { ...EMPTY_DRAFT, attachments: added };
}

function attachCreatedSession(slices: RequestSlices, requestId: string, sessionId: string): void {
  const request = slices.requests[requestId];
  if (!request) return;
  slices.requests[requestId] = { ...request, sessionId, view: sessionId };
  const draft = request.view === null ? undefined : slices.draftByView[request.view];
  if (request.view !== null && draft?.pendingRequestId === requestId) {
    delete slices.draftByView[request.view];
    slices.draftByView[sessionId] = draft;
  }
}

function returnUnstartedDraft(
  slices: RequestSlices,
  request: TrackedRequest,
  requestId: string,
  sessions: Record<string, SessionMeta>,
): void {
  const view = request.view;
  if (request.type !== 'session.create' || view === null || view === NEW_SESSION_VIEW) return;
  if (sessions[view]?.acpSessionId) return;
  const draft = slices.draftByView[view];
  if (draft?.pendingRequestId !== requestId || draftHasContent(slices.draftByView[NEW_SESSION_VIEW])) return;
  delete slices.draftByView[view];
  slices.draftByView[NEW_SESSION_VIEW] = { ...draft, pendingRequestId: null, pendingAttachmentIds: [] };
}

function applyRequestEvent(slices: RequestSlices, event: ServerEvent, sessions: Record<string, SessionMeta>): void {
  for (const requestId of eventRequestIds(event, slices.requests)) {
    const request = slices.requests[requestId]!;
    if (event.type === 'command.error') {
      returnUnstartedDraft(slices, request, requestId, sessions);
      failRequest(slices, requestId, event.message);
    } else if (request.type === 'session.create' && event.type === 'session.updated') {
      attachCreatedSession(slices, requestId, event.session.id);
    } else if (request.awaitingReply && completesRequest(event, request)) {
      completeRequest(slices, requestId);
    }
  }
}

function failLostRequests(slices: RequestSlices): void {
  for (const [requestId, request] of Object.entries(slices.requests)) {
    if (wsClient.isQueued(requestId)) continue;
    if (request.awaitingReply) failRequest(slices, requestId, CONNECTION_LOST_MESSAGE);
    else delete slices.requests[requestId];
  }
}

function updateDraft(
  drafts: Record<string, ComposerDraft>,
  view: string,
  change: (draft: ComposerDraft) => Partial<ComposerDraft>,
): Record<string, ComposerDraft> {
  const draft = drafts[view] ?? EMPTY_DRAFT;
  return { ...drafts, [view]: { ...draft, ...change(draft) } };
}

async function readDraftFiles(files: File[]): Promise<{ added: DraftAttachment[]; error: string | null }> {
  const added: DraftAttachment[] = [];
  let error: string | null = null;
  for (const file of files) {
    try {
      added.push(await fileToDraftAttachment(file));
    } catch (err) {
      error ??= err instanceof Error ? err.message : String(err);
    }
  }
  return { added, error };
}

const ACTIVITY_REFRESH_DEBOUNCE_MS = 500;
const activityRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
const activityRequests = new Map<string, symbol>();
const stageRequests = new Map<string, { sessionId?: string }>();
const HISTORY_PAGE_SIZE = 500;
const LIVE_EVENT_BATCH_MS = 64;
const historyRequests = new Map<string, AbortController>();
const openedHistory = new Set<string>();
const replayedThrough = new Map<string, { seq: number | null; epoch: string }>();
const deliveriesDuringReplay = new Map<string, LoggedEvent[]>();
const liveEvents = new Map<string, LoggedEvent[]>();
let liveBatchTimer: ReturnType<typeof setTimeout> | undefined;
let connectionGeneration = 0;
let sessionListRequest: { removed: Set<string> } | null = null;
const latestPlans = new Map<string, { plan: PlanView | null }>();
const EMPTY_STAGE_LINKS: Record<string, string> = {};

function scheduleActivityRefresh(sessionId: string, load: (id: string) => Promise<void>): void {
  const existing = activityRefreshTimers.get(sessionId);
  if (existing !== undefined) {
    clearTimeout(existing);
  }
  const timer = setTimeout(() => {
    activityRefreshTimers.delete(sessionId);
    void load(sessionId);
  }, ACTIVITY_REFRESH_DEBOUNCE_MS);
  activityRefreshTimers.set(sessionId, timer);
}

export interface AppStoreState {
  connection: ConnectionState;
  sessions: Record<string, SessionMeta>;
  sessionOrder: string[];
  activeSessionId: string | null;
  eventsBySession: Record<string, LoggedEvent[]>;
  activityBySession: Record<string, Activity>;
  loadedSessions: Record<string, boolean>;
  historyStatus: Record<string, 'loading' | 'error'>;
  stagesById: Record<string, StageView>;
  stageSessionById: Record<string, string>;
  stageIdByToolCall: Record<string, Record<string, string>>;
  settings: Settings | null;
  settingsBackupPath: string | null;
  quota: QuotaView | null;
  updating: boolean;
  lastError: string | null;
  errorByView: Record<string, string>;
  requests: Record<string, TrackedRequest>;
  draftByView: Record<string, ComposerDraft>;
  worktreeResultBySession: Record<string, WorktreeResultEvent>;
  worktreeErrorBySession: Record<string, string>;

  setConnection: (connection: ConnectionState) => void;
  setSessions: (list: SessionMeta[]) => void;
  upsertSession: (session: SessionMeta) => void;
  removeSession: (sessionId: string) => void;
  setActiveSession: (sessionId: string | null) => void;
  mergeSessionEvents: (sessionId: string, incoming: LoggedEvent[], markLoaded?: boolean) => void;
  appendSessionEvent: (sessionId: string, event: LoggedEvent) => void;
  upsertStage: (stage: StageView, sessionId?: string, toolCallId?: string) => void;
  loadStage: (stageId: string, sessionId?: string) => Promise<StageView | null>;
  runWorkspaceAction: (sessionId: string, stageId: string, request: {
    action: WorkspaceAction;
    round: number;
    guard: string;
    confirmed: boolean;
  }) => Promise<WorkspaceResult>;
  loadSessionActivity: (sessionId: string) => Promise<void>;
  handleServerEvent: (event: ServerEvent) => void;
  loadSessions: () => Promise<void>;
  loadSessionEvents: (sessionId: string) => Promise<void>;
  loadSettings: () => Promise<void>;
  dismissSettingsBackup: () => void;
  loadQuota: () => Promise<void>;
  loadUpdateStatus: () => Promise<void>;
  updateSettings: (patch: SettingsPatch) => Promise<SettingsSaveResult>;
  sendCommand: (payload: ClientCommandPayload, view: string | null) => string;
  submitDraft: (view: string, payload: ClientCommandPayload) => string;
  setDraftText: (view: string, text: string) => void;
  addDraftFiles: (view: string, files: File[]) => Promise<void>;
  removeDraftAttachment: (view: string, attachmentId: string) => void;
  dismissAttachmentError: (view: string) => void;
  clearWorktreeFeedback: (sessionId: string) => void;
  clearViewError: (view: string) => void;
  setError: (message: string | null) => void;
  clearError: () => void;
}

const DISMISSED_BACKUP_KEY = 'ai-orchestrator:dismissed-settings-backup';

function readDismissedBackup(): string | null {
  try {
    return window.localStorage.getItem(DISMISSED_BACKUP_KEY);
  } catch {
    return null;
  }
}

function writeDismissedBackup(backup: string): void {
  try {
    window.localStorage.setItem(DISMISSED_BACKUP_KEY, backup);
  } catch {
  }
}

function sortSessionIds(map: Record<string, SessionMeta>): string[] {
  return Object.values(map)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
    .map((session) => session.id);
}

function mergeSortedEvents(existing: LoggedEvent[], incoming: LoggedEvent[]): LoggedEvent[] {
  if (incoming.length === 0) return existing;
  const sorted = [...incoming].sort((a, b) => a.seq - b.seq);
  if (!existing.length || sorted[0]!.seq > existing.at(-1)!.seq) {
    return existing.concat(sorted.filter((event, index) => event.seq !== sorted[index - 1]?.seq));
  }

  const merged: LoggedEvent[] = [];
  let left = 0;
  let right = 0;
  let added = false;
  while (left < existing.length && right < sorted.length) {
    const live = existing[left]!;
    const replayed = sorted[right]!;
    if (live.seq <= replayed.seq) {
      merged.push(live);
      left += 1;
    }
    if (replayed.seq <= live.seq) {
      if (replayed.seq < live.seq && merged.at(-1)?.seq !== replayed.seq) {
        merged.push(replayed);
        added = true;
      }
      right += 1;
    }
  }
  while (left < existing.length) merged.push(existing[left++]!);
  while (right < sorted.length) {
    const event = sorted[right++]!;
    if (merged.at(-1)?.seq !== event.seq) {
      merged.push(event);
      added = true;
    }
  }
  return added ? merged : existing;
}

function stageLinksFromEvents(links: Record<string, string> | undefined, events: LoggedEvent[]) {
  let updated = links;
  for (const event of events) {
    if (event.dir !== 'app' || event.kind !== 'stage.linked' || !event.payload || typeof event.payload !== 'object') continue;
    const { stageId, toolCallId } = event.payload as { stageId?: unknown; toolCallId?: unknown };
    if (typeof stageId !== 'string') continue;
    if (updated === links) updated = { ...links };
    for (const [id, linked] of Object.entries(updated!)) {
      if (linked === stageId) delete updated![id];
    }
    if (typeof toolCallId === 'string') updated![toolCallId] = stageId;
  }
  return updated;
}

async function fetchEventPage(sessionId: string, cursor: string, signal: AbortSignal): Promise<EventPage> {
  const url = '/api/sessions/' + encodeURIComponent(sessionId) + '/events?limit=' + HISTORY_PAGE_SIZE + cursor;
  const response = await apiFetch(url, { signal });
  if (!response.ok) throw new Error('Could not load session events (HTTP ' + response.status + ')');
  return (await response.json()) as EventPage;
}

function takeLiveEvents(sessionId: string): LoggedEvent[] {
  const batch = liveEvents.get(sessionId) ?? [];
  liveEvents.delete(sessionId);
  return batch;
}

function advanceReplayCursor(events: LoggedEvent[], cursor: number): number {
  let start = 0;
  let end = events.length;
  while (start < end) {
    const middle = Math.floor((start + end) / 2);
    if (events[middle]!.seq <= cursor) start = middle + 1;
    else end = middle;
  }
  while (events[start]?.seq === cursor + 1) {
    cursor += 1;
    start += 1;
  }
  return cursor;
}

export const useAppStore = create<AppStoreState>((set, get) => ({
  connection: 'connecting',
  sessions: {},
  sessionOrder: [],
  activeSessionId: null,
  eventsBySession: {},
  activityBySession: {},
  loadedSessions: {},
  historyStatus: {},
  stagesById: {},
  stageSessionById: {},
  stageIdByToolCall: {},
  settings: null,
  settingsBackupPath: null,
  quota: null,
  updating: false,
  lastError: null,
  errorByView: {},
  requests: {},
  draftByView: {},
  worktreeResultBySession: {},
  worktreeErrorBySession: {},

  setConnection: (connection) => {
    const previous = get().connection;
    if (previous === connection) return;
    if (connection === 'disconnected' || connection === 'expired') {
      set((state) => {
        const slices = copyRequestSlices(state);
        failLostRequests(slices);
        return slices;
      });
    }
    if (connection === 'disconnected' || connection === 'expired' || connection === 'connected') {
      connectionGeneration += 1;
      for (const id of liveEvents.keys()) get().mergeSessionEvents(id, takeLiveEvents(id));
      for (const request of historyRequests.values()) request.abort();
      historyRequests.clear();
      deliveriesDuringReplay.clear();
      activityRequests.clear();
      stageRequests.clear();
      sessionListRequest = null;
      set((state) => {
        const historyStatus = { ...state.historyStatus };
        for (const id of openedHistory) historyStatus[id] = 'loading';
        return { loadedSessions: {}, historyStatus };
      });
    }
    set({ connection });
    if (connection === 'connected') {
      const active = get().activeSessionId;
      const sessions = active ? [active, ...[...openedHistory].filter((id) => id !== active)] : [...openedHistory];
      for (const id of sessions) {
        void get().loadSessionEvents(id);
        void get().loadSessionActivity(id);
      }
    }
  },

  setSessions: (list) => {
    const next: Record<string, SessionMeta> = {};
    for (const session of list) {
      next[session.id] = session;
    }
    set({ sessions: next, sessionOrder: sortSessionIds(next) });
  },

  upsertSession: (session) => {
    set((state) => {
      const next = { ...state.sessions, [session.id]: session };
      return {
        sessions: next,
        sessionOrder: sortSessionIds(next),
      };
    });
  },

  removeSession: (sessionId) => {
    sessionListRequest?.removed.add(sessionId);
    historyRequests.get(sessionId)?.abort();
    historyRequests.delete(sessionId);
    openedHistory.delete(sessionId);
    replayedThrough.delete(sessionId);
    deliveriesDuringReplay.delete(sessionId);
    liveEvents.delete(sessionId);
    latestPlans.delete(sessionId);
    for (const [stageId, request] of stageRequests) {
      if (request.sessionId === sessionId) stageRequests.delete(stageId);
    }
    activityRequests.delete(sessionId);
    const timer = activityRefreshTimers.get(sessionId);
    if (timer !== undefined) {
      clearTimeout(timer);
      activityRefreshTimers.delete(sessionId);
    }
    set((state) => {
      const nextSessions = { ...state.sessions };
      delete nextSessions[sessionId];
      const nextEvents = { ...state.eventsBySession };
      delete nextEvents[sessionId];
      const nextActivity = { ...state.activityBySession };
      delete nextActivity[sessionId];
      const nextLoaded = { ...state.loadedSessions };
      delete nextLoaded[sessionId];
      const nextHistoryStatus = { ...state.historyStatus };
      delete nextHistoryStatus[sessionId];
      const stagesById = { ...state.stagesById };
      const stageSessionById = { ...state.stageSessionById };
      const stageIdByToolCall = { ...state.stageIdByToolCall };
      delete stageIdByToolCall[sessionId];
      for (const [id, owner] of Object.entries(stageSessionById)) {
        if (owner === sessionId) {
          stageRequests.delete(id);
          delete stagesById[id];
          delete stageSessionById[id];
        }
      }
      const nextWorktreeResult = { ...state.worktreeResultBySession };
      delete nextWorktreeResult[sessionId];
      const nextWorktreeError = { ...state.worktreeErrorBySession };
      delete nextWorktreeError[sessionId];
      const nextErrors = { ...state.errorByView };
      delete nextErrors[sessionId];
      const nextDrafts = { ...state.draftByView };
      revokeDraftPreviews(nextDrafts[sessionId]?.attachments ?? []);
      delete nextDrafts[sessionId];
      const nextRequests = Object.fromEntries(
        Object.entries(state.requests).filter(([, request]) => request.view !== sessionId),
      );
      return {
        sessions: nextSessions,
        sessionOrder: sortSessionIds(nextSessions),
        eventsBySession: nextEvents,
        activityBySession: nextActivity,
        loadedSessions: nextLoaded,
        historyStatus: nextHistoryStatus,
        stagesById,
        stageSessionById,
        stageIdByToolCall,
        worktreeResultBySession: nextWorktreeResult,
        worktreeErrorBySession: nextWorktreeError,
        errorByView: nextErrors,
        draftByView: nextDrafts,
        requests: nextRequests,
        activeSessionId: state.activeSessionId === sessionId ? null : state.activeSessionId,
      };
    });
  },

  setActiveSession: (sessionId) => {
    set({ activeSessionId: sessionId });
  },

  mergeSessionEvents: (sessionId, incoming, markLoaded = false) => {
    set((state) => {
      const current = state.eventsBySession[sessionId] ?? [];
      const merged = mergeSortedEvents(current, incoming);
      const stageLinksChanged = incoming.some((event) => event.kind === 'stage.linked' && event.dir === 'app');
      const links = stageLinksChanged ? stageLinksFromEvents(state.stageIdByToolCall[sessionId], merged) : undefined;
      if (merged === current && !markLoaded) return state;
      return {
        eventsBySession: { ...state.eventsBySession, [sessionId]: merged },
        loadedSessions: markLoaded
          ? { ...state.loadedSessions, [sessionId]: true }
          : state.loadedSessions,
        stageIdByToolCall: links
          ? { ...state.stageIdByToolCall, [sessionId]: links }
          : state.stageIdByToolCall,
      };
    });
  },

  appendSessionEvent: (sessionId, event) => {
    if (replayedThrough.has(sessionId) && !get().loadedSessions[sessionId]) {
      const deliveries = deliveriesDuringReplay.get(sessionId);
      if (deliveries) deliveries.push(event);
      else deliveriesDuringReplay.set(sessionId, [event]);
    }
    const batch = liveEvents.get(sessionId);
    if (batch) batch.push(event);
    else liveEvents.set(sessionId, [event]);
    if (liveBatchTimer !== undefined) return;
    liveBatchTimer = setTimeout(() => {
      liveBatchTimer = undefined;
      for (const id of [...liveEvents.keys()]) {
        get().mergeSessionEvents(id, takeLiveEvents(id));
        const cursor = replayedThrough.get(id);
        const state = get();
        if (cursor?.seq == null || !state.loadedSessions[id]) continue;
        const events = state.eventsBySession[id] ?? [];
        const contiguous = advanceReplayCursor(events, cursor.seq);
        replayedThrough.set(id, { ...cursor, seq: contiguous });
        if (state.connection === 'connected' && contiguous < (events.at(-1)?.seq ?? 0)) {
          void get().loadSessionEvents(id);
        }
      }
    }, LIVE_EVENT_BATCH_MS);
  },

  upsertStage: (stage, sessionId, toolCallId) => {
    set((state) => ({
      stagesById: { ...state.stagesById, [stage.id]: stage },
      stageSessionById: sessionId ? { ...state.stageSessionById, [stage.id]: sessionId } : state.stageSessionById,
      stageIdByToolCall: sessionId && toolCallId
        ? {
            ...state.stageIdByToolCall,
            [sessionId]: { ...state.stageIdByToolCall[sessionId], [toolCallId]: stage.id },
          }
        : state.stageIdByToolCall,
    }));
  },

  loadStage: async (stageId, sessionId) => {
    const request = { sessionId };
    stageRequests.set(stageId, request);
    const generation = connectionGeneration;
    const session = sessionId ? get().sessions[sessionId] : undefined;
    const previous = get().stagesById[stageId];
    try {
      const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
      const response = await apiFetch(`/api/stages/${encodeURIComponent(stageId)}${query}`);
      if (!response.ok) {
        return null;
      }
      const stage = (await response.json()) as StageView;
      if (stage?.id === stageId && generation === connectionGeneration && stageRequests.get(stageId) === request) {
        if (session && sessionId && !get().sessions[sessionId]) return null;
        const latest = get().stagesById[stageId];
        if (latest !== previous) {
          return !sessionId || get().stageSessionById[stageId] === sessionId ? latest ?? null : null;
        }
        get().upsertStage(stage, sessionId);
        return stage;
      }
      return null;
    } catch {
      return null;
    } finally {
      if (stageRequests.get(stageId) === request) stageRequests.delete(stageId);
    }
  },

  runWorkspaceAction: async (sessionId, stageId, request) => {
    const generation = connectionGeneration;
    const session = get().sessions[sessionId];
    const previous = get().stagesById[stageId];
    let result: WorkspaceResult;
    try {
      const response = await apiFetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/stages/${encodeURIComponent(stageId)}/workspace`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(request),
        },
      );
      const body = (await response.json()) as Partial<WorkspaceResult>;
      result = {
        stage: body.stage?.id === stageId ? body.stage : null,
        error: response.ok ? null : body.error ?? `Workspace action failed (HTTP ${response.status}).`,
        command: body.command ?? null,
        patch: body.patch ?? null,
      };
    } catch {
      result = { stage: null, error: 'Could not get a workspace response from the app server.', command: null, patch: null };
    }
    if (generation !== connectionGeneration || (session && !get().sessions[sessionId])) return result;
    if (result.stage && get().stagesById[stageId] === previous) {
      get().upsertStage(result.stage, sessionId);
    } else if (!result.stage) {
      void get().loadStage(stageId, sessionId);
    }
    void get().loadSessionActivity(sessionId);
    return result;
  },

  loadSessionActivity: async (sessionId) => {
    const request = Symbol();
    activityRequests.set(sessionId, request);
    const before = get();
    const previousPlan = latestPlans.get(sessionId);
    try {
      const response = await apiFetch('/api/sessions/' + encodeURIComponent(sessionId) + '/activity');
      if (!response.ok) return;
      const activity = (await response.json()) as Activity;
      if (activityRequests.get(sessionId) !== request || !activity || !Array.isArray(activity.actors)) return;
      set((state) => {
        const stagesById = { ...state.stagesById };
        const stageSessionById = { ...state.stageSessionById };
        const incoming = new Map(activity.stages.map((stage) => [stage.id, stage]));
        for (const [id, owner] of Object.entries(stageSessionById)) {
          if (owner !== sessionId || stagesById[id] !== before.stagesById[id]) continue;
          if (!incoming.has(id)) {
            delete stagesById[id];
            delete stageSessionById[id];
          }
        }
        for (const stage of activity.stages) {
          if (stagesById[stage.id] !== before.stagesById[stage.id]) continue;
          const owner = stageSessionById[stage.id];
          if (owner && owner !== sessionId) continue;
          stagesById[stage.id] = stage;
          stageSessionById[stage.id] = sessionId;
        }
        const latestPlan = latestPlans.get(sessionId);
        const stages = Object.values(stagesById).filter((stage) => stageSessionById[stage.id] === sessionId);
        const plan = latestPlan && latestPlan !== previousPlan ? latestPlan.plan : activity.plan;
        return {
          stagesById,
          stageSessionById,
          activityBySession: { ...state.activityBySession, [sessionId]: { ...activity, plan, stages } },
        };
      });
    } catch {
    } finally {
      if (activityRequests.get(sessionId) === request) activityRequests.delete(sessionId);
    }
  },

  handleServerEvent: (event) => {
    if (eventRequestIds(event, get().requests).length > 0) {
      set((state) => {
        const slices = copyRequestSlices(state);
        applyRequestEvent(slices, event, state.sessions);
        return slices;
      });
    }
    switch (event.type) {
      case 'session.updated':
        get().upsertSession(event.session);
        return;
      case 'session.deleted':
        get().removeSession(event.sessionId);
        return;
      case 'session.event':
        get().appendSessionEvent(event.sessionId, event.event);
        if (event.sessionId === get().activeSessionId) {
          scheduleActivityRefresh(event.sessionId, get().loadSessionActivity);
        }
        return;
      case 'session.logError':
        set((state) => ({
          errorByView: {
            ...state.errorByView,
            [event.sessionId]: 'Could not save session history. Close and reopen the app before continuing this session.',
          },
        }));
        return;
      case 'stage.updated':
        get().upsertStage(event.stage, event.sessionId, event.toolCallId);
        if (event.sessionId === get().activeSessionId) {
          scheduleActivityRefresh(event.sessionId, get().loadSessionActivity);
        }
        return;
      case 'plan.updated':
        latestPlans.set(event.sessionId, { plan: event.plan });
        set((state) => {
          const activity = state.activityBySession[event.sessionId];
          if (!activity) {
            return state;
          }
          return {
            activityBySession: {
              ...state.activityBySession,
              [event.sessionId]: { ...activity, plan: event.plan },
            },
          };
        });
        return;
      case 'quota.updated':
        set({ quota: event.quota });
        return;
      case 'update.status':
        set({ updating: event.updating });
        return;
      case 'worktree.result':
        set((state) => {
          const nextErrors = { ...state.worktreeErrorBySession };
          delete nextErrors[event.sessionId];
          return {
            worktreeResultBySession: { ...state.worktreeResultBySession, [event.sessionId]: event },
            worktreeErrorBySession: nextErrors,
          };
        });
        return;
      case 'command.error':
        if (event.requestId === '') set({ lastError: event.message });
        return;
      default:
        return;
    }
  },

  loadSessions: async () => {
    const request = { removed: new Set<string>() };
    sessionListRequest = request;
    const before = get().sessions;
    try {
      const response = await apiFetch('/api/sessions');
      if (!response.ok) return;
      const list = (await response.json()) as SessionMeta[];
      if (sessionListRequest !== request || !Array.isArray(list)) return;
      const current = get().sessions;
      const merged = new Map(list.filter((session) => !request.removed.has(session.id)).map((session) => [session.id, session]));
      for (const [id, session] of Object.entries(current)) {
        if (session !== before[id]) merged.set(id, session);
        else if (!merged.has(id)) get().removeSession(id);
      }
      get().setSessions([...merged.values()]);
    } catch {
    } finally {
      if (sessionListRequest === request) sessionListRequest = null;
    }
  },

  loadSessionEvents: async (sessionId) => {
    openedHistory.add(sessionId);
    if (historyRequests.has(sessionId)) return;
    const request = new AbortController();
    historyRequests.set(sessionId, request);
    set((state) => ({
      loadedSessions: { ...state.loadedSessions, [sessionId]: false },
      historyStatus: { ...state.historyStatus, [sessionId]: 'loading' },
    }));

    const isCurrent = () => historyRequests.get(sessionId) === request;
    const loadPage = (cursor: string) => fetchEventPage(sessionId, cursor, request.signal);
    const resetHistory = () => {
      const deliveries = mergeSortedEvents([], deliveriesDuringReplay.get(sessionId) ?? []);
      replayedThrough.delete(sessionId);
      set((state) => ({
        eventsBySession: { ...state.eventsBySession, [sessionId]: deliveries },
        stageIdByToolCall: {
          ...state.stageIdByToolCall,
          [sessionId]: stageLinksFromEvents(undefined, deliveries) ?? {},
        },
      }));
    };
    try {
      const previous = replayedThrough.get(sessionId);
      let cursor = previous?.seq ?? 0;
      let epoch = previous?.epoch;
      let needsTail = previous?.seq == null;
      if (!needsTail) {
        const first = await loadPage('&after=' + cursor);
        if (!isCurrent()) return;
        if (first.epoch !== epoch || first.latestSeq < cursor) {
          epoch = undefined;
          needsTail = true;
          resetHistory();
        } else {
          let page = first;
          const missed: LoggedEvent[][] = [];
          while (true) {
            if (page.epoch !== epoch || page.latestSeq < cursor) throw new Error('Session history changed during replay');
            const last = page.events.at(-1)?.seq ?? cursor;
            if (page.hasNewer && last <= cursor) throw new Error('Invalid newer event page');
            missed.push(page.events);
            cursor = page.hasNewer ? last : Math.max(last, page.latestSeq);
            if (!page.hasNewer) break;
            page = await loadPage('&after=' + cursor);
            if (!isCurrent()) return;
          }
          get().mergeSessionEvents(sessionId, missed.flat());
        }
      }

      if (needsTail) {
        const tail = await loadPage('');
        if (!isCurrent()) return;
        if (epoch !== undefined && epoch !== tail.epoch) resetHistory();
        replayedThrough.set(sessionId, { seq: null, epoch: tail.epoch });
        get().mergeSessionEvents(sessionId, [...tail.events, ...takeLiveEvents(sessionId)]);
        const older: LoggedEvent[][] = [];
        let page = tail;
        while (page.hasOlder) {
          const first = page.events[0]!.seq;
          page = await loadPage('&before=' + first);
          if (!isCurrent()) return;
          if (page.epoch !== tail.epoch || page.latestSeq < tail.latestSeq) {
            throw new Error('Session history changed during replay');
          }
          if (page.events.length === 0 || page.events[0]!.seq >= first) throw new Error('Invalid older event page');
          older.push(page.events);
        }
        get().mergeSessionEvents(sessionId, older.reverse().flat());
        cursor = tail.latestSeq;
        epoch = tail.epoch;
      }

      if (epoch === undefined) throw new Error('Missing session history epoch');
      get().mergeSessionEvents(sessionId, takeLiveEvents(sessionId), true);
      const events = get().eventsBySession[sessionId] ?? [];
      replayedThrough.set(sessionId, { seq: advanceReplayCursor(events, cursor), epoch });
      deliveriesDuringReplay.delete(sessionId);
      set((state) => {
        const historyStatus = { ...state.historyStatus };
        delete historyStatus[sessionId];
        return { historyStatus };
      });
    } catch {
      if (!isCurrent()) return;
      set((state) => ({ historyStatus: { ...state.historyStatus, [sessionId]: 'error' } }));
    } finally {
      if (isCurrent()) historyRequests.delete(sessionId);
    }
  },

  loadSettings: async () => {
    try {
      const response = await apiFetch('/api/settings');
      if (!response.ok) {
        return;
      }
      const { corruptSettingsBackup, ...settings } = (await response.json()) as Settings & {
        corruptSettingsBackup?: unknown;
      };
      const backup = typeof corruptSettingsBackup === 'string' ? corruptSettingsBackup : null;
      set({ settings, settingsBackupPath: backup && backup !== readDismissedBackup() ? backup : null });
    } catch {
    }
  },

  dismissSettingsBackup: () => {
    const backup = get().settingsBackupPath;
    if (backup) {
      writeDismissedBackup(backup);
    }
    set({ settingsBackupPath: null });
  },

  loadQuota: async () => {
    try {
      const response = await apiFetch('/api/quota');
      if (!response.ok) {
        return;
      }
      const quota = (await response.json()) as QuotaView | null;
      if (quota && Array.isArray(quota.agy)) {
        set({ quota });
      }
    } catch {
    }
  },

  loadUpdateStatus: async () => {
    try {
      const response = await apiFetch('/api/update-status');
      if (!response.ok) {
        return;
      }
      const data = (await response.json()) as { updating?: unknown } | null;
      if (data && typeof data.updating === 'boolean') {
        set({ updating: data.updating });
      }
    } catch {
    }
  },

  updateSettings: async (patch) => {
    try {
      const response = await apiFetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (!response.ok) {
        return await readSaveError(response);
      }
      const updated = (await response.json()) as Settings;
      set({ settings: updated });
      return updated;
    } catch {
      return { error: 'Could not reach the app server.' };
    }
  },

  sendCommand: (payload, view) => {
    const requestId = wsClient.send(payload);
    set((state) => ({ requests: { ...state.requests, [requestId]: trackRequest(payload, view) } }));
    return requestId;
  },

  submitDraft: (view, payload) => {
    get().clearViewError(view);
    const requestId = get().sendCommand(payload, view);
    set((state) => ({
      draftByView: updateDraft(state.draftByView, view, (draft) => ({
        pendingRequestId: requestId,
        pendingAttachmentIds: draft.attachments.map((item) => item.id),
        attachmentError: null,
      })),
    }));
    return requestId;
  },

  setDraftText: (view, text) => {
    set((state) => ({ draftByView: updateDraft(state.draftByView, view, () => ({ text })) }));
  },

  addDraftFiles: async (view, files) => {
    if (files.length === 0 || get().draftByView[view]?.pendingRequestId) return;
    const { added, error } = await readDraftFiles(files);
    set((state) => ({
      draftByView: updateDraft(state.draftByView, view, (draft) => {
        const { kept, refused, error: limitError } = keepWithinUploadLimit(draft.attachments, added);
        revokeDraftPreviews(refused);
        return { attachments: [...draft.attachments, ...kept], attachmentError: error ?? limitError };
      }),
    }));
  },

  removeDraftAttachment: (view, attachmentId) => {
    set((state) => ({
      draftByView: updateDraft(state.draftByView, view, (draft) => {
        revokeDraftPreviews(draft.attachments.filter((item) => item.id === attachmentId));
        return { attachments: draft.attachments.filter((item) => item.id !== attachmentId) };
      }),
    }));
  },

  dismissAttachmentError: (view) => {
    set((state) => ({ draftByView: updateDraft(state.draftByView, view, () => ({ attachmentError: null })) }));
  },

  clearWorktreeFeedback: (sessionId) => {
    set((state) => {
      const nextErrors = { ...state.worktreeErrorBySession };
      delete nextErrors[sessionId];
      const existing = state.worktreeResultBySession[sessionId];
      const nextResults = { ...state.worktreeResultBySession };
      if (existing && !existing.ok) {
        delete nextResults[sessionId];
      }
      return {
        worktreeErrorBySession: nextErrors,
        worktreeResultBySession: nextResults,
      };
    });
  },

  clearViewError: (view) => {
    set((state) => {
      if (!(view in state.errorByView)) return state;
      const errorByView = { ...state.errorByView };
      delete errorByView[view];
      return { errorByView };
    });
  },

  setError: (message) => {
    set({ lastError: message });
  },

  clearError: () => {
    set({ lastError: null });
  },
}));

export function useSessionStageViews(sessionId: string | null): Record<string, StageView> {
  const stages = useAppStore((state) => state.stagesById);
  const owners = useAppStore((state) => state.stageSessionById);
  return useMemo(() => Object.fromEntries(Object.entries(stages).filter(([id]) => owners[id] === sessionId)),
    [stages, owners, sessionId]);
}

export function useSessionStageLinks(sessionId: string | null): Record<string, string> {
  return useAppStore((state) => (sessionId ? state.stageIdByToolCall[sessionId] : undefined) ?? EMPTY_STAGE_LINKS);
}
