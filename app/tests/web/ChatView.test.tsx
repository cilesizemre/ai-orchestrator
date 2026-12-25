import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SessionMeta } from '../../shared/types.js';
import { ChatView } from '../../web/chat/ChatView.js';
import { useAppStore } from '../../web/state/store.js';
import { wsClient } from '../../web/state/wsClient.js';

function session(id: string): SessionMeta {
  return {
    id,
    title: `Session ${id}`,
    repo: '/tmp/repo',
    checkout: { kind: 'current', path: '/tmp/repo', branch: 'main' },
    team: {
      coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto' },
      implementers: [],
    },
    mode: 'auto',
    acpSessionId: `acp-${id}`,
    status: 'idle',
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
    doneAt: null,
  };
}

function renderChat(sessionId: string) {
  return <ChatView sessionId={sessionId} rightOpen={false} onToggleRight={vi.fn()} />;
}

beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json([]));
  useAppStore.setState({
    sessions: { a: session('a'), b: session('b') },
    eventsBySession: { a: [], b: [] },
  });
});

afterEach(() => {
  cleanup();
  useAppStore.setState(useAppStore.getInitialState(), true);
  vi.restoreAllMocks();
});

it('attaches a dropped file once, to the session it was dropped on', async () => {
  const { rerender } = render(renderChat('a'));
  const file = new File(['token'], 'secret.txt', { type: 'text/plain' });
  fireEvent.drop(screen.getByText('No messages yet.'), { dataTransfer: { types: ['Files'], files: [file] } });
  await waitFor(() => expect(screen.getByText('secret.txt')).toBeTruthy());

  rerender(renderChat('b'));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.queryByText('secret.txt')).toBeNull();
  expect(useAppStore.getState().draftByView.b).toBeUndefined();

  rerender(renderChat('a'));
  expect(screen.getAllByText('secret.txt')).toHaveLength(1);
});

it('shows only the errors of the open session', () => {
  useAppStore.setState({ errorByView: { a: 'Prompt failed in A' } });
  const { rerender } = render(renderChat('b'));
  expect(screen.queryByText('Prompt failed in A')).toBeNull();

  rerender(renderChat('a'));
  expect(screen.getByText('Prompt failed in A')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  expect(useAppStore.getState().errorByView).toEqual({});
});

it('keeps a pending permission answerable while the composer waits, and re-enables it when the answer fails', () => {
  const send = vi.spyOn(wsClient, 'send').mockReturnValue('answer-1');
  useAppStore.setState({
    sessions: { a: { ...session('a'), status: 'waiting' } },
    eventsBySession: {
      a: [{
        seq: 1,
        at: '2026-12-01T10:00:01.000Z',
        dir: 'app',
        kind: 'permission.request',
        payload: { permissionId: 'perm-1', toolCall: { title: 'npm test' }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] },
      }],
    },
  });
  render(renderChat('a'));

  expect((screen.getByRole('textbox', { name: 'Message the coordinator' }) as HTMLTextAreaElement).disabled).toBe(true);
  const allow = screen.getByRole('button', { name: 'Allow' }) as HTMLButtonElement;
  fireEvent.click(allow);
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'permission.answer', permissionId: 'perm-1', optionId: 'allow' }));
  expect(allow.disabled).toBe(true);

  act(() => useAppStore.getState().handleServerEvent({ type: 'command.error', requestId: 'answer-1', message: 'Answer failed' }));
  expect(allow.disabled).toBe(false);
  expect(screen.getByText('Answer failed')).toBeTruthy();
});
