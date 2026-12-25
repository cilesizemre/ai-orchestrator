import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionMeta, Team } from '../../shared/types.js';
import {
  CONNECTION_LOST_MESSAGE,
  NEW_SESSION_VIEW,
  pendingPermissionAnswers,
  useAppStore,
  worktreeActionPending,
} from '../../web/state/store.js';
import { wsClient } from '../../web/state/wsClient.js';

const team: Team = {
  coordinator: { backend: 'agy', model: 'neon', effort: 'low', mode: 'auto' },
  implementers: [],
};

function session(id: string): SessionMeta {
  return {
    id,
    title: id,
    repo: '/repo',
    checkout: { kind: 'current', path: '/repo', branch: 'main' },
    team,
    mode: 'auto',
    acpSessionId: null,
    status: 'starting',
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
    doneAt: null,
  };
}

function store() {
  return useAppStore.getState();
}

function mockRequestIds(...ids: string[]) {
  const send = vi.spyOn(wsClient, 'send');
  for (const id of ids) send.mockReturnValueOnce(id);
  return send;
}

afterEach(() => {
  wsClient.disconnect();
  useAppStore.setState(useAppStore.getInitialState(), true);
  vi.restoreAllMocks();
});

describe('request tracking', () => {
  it('shows each error only in the view that sent the command', () => {
    mockRequestIds('mode-a', 'done-b', 'other-client');
    store().sendCommand({ type: 'session.setMode', sessionId: 'a', mode: 'plan' }, 'a');
    store().sendCommand({ type: 'session.markDone', sessionId: 'b', removeWorktree: false }, null);

    store().handleServerEvent({ type: 'command.error', requestId: 'mode-a', message: 'Mode failed' });
    store().handleServerEvent({ type: 'command.error', requestId: 'done-b', message: 'Done failed' });
    store().handleServerEvent({ type: 'command.error', requestId: 'unknown', message: 'Not ours' });

    expect(store().errorByView).toEqual({ a: 'Mode failed' });
    expect(store().lastError).toBe('Done failed');
    store().handleServerEvent({ type: 'command.error', requestId: '', message: 'Invalid JSON command' });
    expect(store().lastError).toBe('Invalid JSON command');
  });

  it('moves a New Session draft to the created session and keeps it when the first prompt fails', () => {
    mockRequestIds('create-1');
    store().setDraftText(NEW_SESSION_VIEW, 'Build the feature');
    store().submitDraft(NEW_SESSION_VIEW, {
      type: 'session.create', repo: '/repo', choice: { kind: 'current' }, team, prompt: 'Build the feature',
    });
    expect(store().requests['create-1']?.launch).toEqual({ team, repo: '/repo' });

    store().handleServerEvent({ type: 'session.updated', session: session('s-1'), requestId: 'create-1' });
    expect(store().draftByView[NEW_SESSION_VIEW]).toBeUndefined();
    expect(store().draftByView['s-1']).toMatchObject({ text: 'Build the feature', pendingRequestId: 'create-1' });

    store().handleServerEvent({ type: 'session.updated', session: { ...session('s-1'), acpSessionId: 'acp-1', status: 'running' } });
    store().handleServerEvent({ type: 'command.error', requestId: 'create-1', message: 'The first prompt failed: no' });
    expect(store().draftByView['s-1']).toMatchObject({ text: 'Build the feature', pendingRequestId: null });
    expect(store().errorByView).toEqual({ 's-1': 'The first prompt failed: no' });
  });

  it('clears a created session draft once its first prompt is accepted', () => {
    mockRequestIds('create-1');
    store().setDraftText(NEW_SESSION_VIEW, 'Ship it');
    store().submitDraft(NEW_SESSION_VIEW, {
      type: 'session.create', repo: '/repo', choice: { kind: 'current' }, team, prompt: 'Ship it',
    });
    store().handleServerEvent({ type: 'session.updated', session: session('s-1'), requestId: 'create-1' });
    store().handleServerEvent({ type: 'prompt.accepted', requestId: 'create-1', sessionId: 's-1' });

    expect(store().draftByView).toEqual({});
  });

  it('fails waiting requests with a connection error when the socket drops and keeps their drafts', () => {
    store().setConnection('connected');
    mockRequestIds('merge-1', 'prompt-1', 'delete-1', 'open-1', 'answer-1');
    store().sendCommand({ type: 'worktree.merge', sessionId: 'a', previewId: 'p' }, 'a');
    store().setDraftText('b', 'Keep me');
    store().submitDraft('b', { type: 'session.prompt', sessionId: 'b', text: 'Keep me' });
    store().sendCommand({ type: 'session.delete', sessionId: 'c', removeWorktree: false }, null);
    store().sendCommand({ type: 'session.open', sessionId: 'd' }, 'd');
    store().sendCommand({ type: 'permission.answer', sessionId: 'b', permissionId: 'perm-1', optionId: 'allow' }, 'b');
    expect(worktreeActionPending(store().requests, 'a')).toBe('merge');
    expect(pendingPermissionAnswers(store().requests, 'b')).toEqual(new Set(['perm-1']));

    store().setConnection('disconnected');

    expect(worktreeActionPending(store().requests, 'a')).toBeUndefined();
    expect(pendingPermissionAnswers(store().requests, 'b')).toEqual(new Set());
    expect(store().worktreeErrorBySession).toEqual({ a: CONNECTION_LOST_MESSAGE });
    expect(store().draftByView.b).toMatchObject({ text: 'Keep me', pendingRequestId: null });
    expect(store().errorByView).toEqual({ b: CONNECTION_LOST_MESSAGE });
    expect(store().lastError).toBe(CONNECTION_LOST_MESSAGE);
    expect(store().requests).toEqual({});
  });

  it('keeps a command that is still queued for the next connection', () => {
    store().setDraftText('a', 'Queued');
    const requestId = store().submitDraft('a', { type: 'session.prompt', sessionId: 'a', text: 'Queued' });
    expect(wsClient.isQueued(requestId)).toBe(true);

    store().setConnection('disconnected');

    expect(store().draftByView.a?.pendingRequestId).toBe(requestId);
    expect(store().errorByView).toEqual({});
  });

  it('keeps a resolved permission answer submitted and does not report it as lost', () => {
    store().setConnection('connected');
    mockRequestIds('answer-1');
    store().sendCommand({ type: 'permission.answer', sessionId: 'a', permissionId: 'perm-1', optionId: 'allow' }, 'a');
    store().handleServerEvent({
      type: 'permission.resolved', sessionId: 'a', permissionId: 'perm-1', outcome: 'selected', optionId: 'allow',
    });
    expect(pendingPermissionAnswers(store().requests, 'a')).toEqual(new Set(['perm-1']));
    expect(store().requests['answer-1']?.awaitingReply).toBe(false);

    store().setConnection('disconnected');
    expect(store().errorByView).toEqual({});
  });

  it('returns the draft to New Session when the agent never started', () => {
    mockRequestIds('create-1');
    store().setDraftText(NEW_SESSION_VIEW, 'Try again later');
    store().submitDraft(NEW_SESSION_VIEW, {
      type: 'session.create', repo: '/repo', choice: { kind: 'current' }, team, prompt: 'Try again later',
    });
    store().handleServerEvent({ type: 'session.updated', session: session('s-1'), requestId: 'create-1' });
    store().handleServerEvent({ type: 'session.updated', session: { ...session('s-1'), status: 'error' } });
    store().handleServerEvent({ type: 'command.error', requestId: 'create-1', message: 'Agent failed to start' });

    expect(store().draftByView).toEqual({
      [NEW_SESSION_VIEW]: expect.objectContaining({ text: 'Try again later', pendingRequestId: null }),
    });
    expect(store().errorByView).toEqual({ 's-1': 'Agent failed to start' });
  });

  it('keeps an attachment that finished loading after the prompt was sent', async () => {
    mockRequestIds('prompt-1');
    let finishRead!: (buffer: ArrayBuffer) => void;
    const file = new File(['late'], 'late.txt', { type: 'text/plain' });
    vi.spyOn(file, 'arrayBuffer').mockReturnValue(new Promise((resolve) => { finishRead = resolve; }));
    const loading = store().addDraftFiles('a', [file]);
    store().setDraftText('a', 'Send now');
    store().submitDraft('a', { type: 'session.prompt', sessionId: 'a', text: 'Send now' });
    finishRead(new TextEncoder().encode('late').buffer as ArrayBuffer);
    await loading;

    store().handleServerEvent({ type: 'prompt.accepted', requestId: 'prompt-1', sessionId: 'a' });
    expect(store().draftByView.a).toMatchObject({ text: '', pendingRequestId: null });
    expect(store().draftByView.a?.attachments.map((item) => item.name)).toEqual(['late.txt']);
  });
});
