import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { WorktreeMergePreview } from '../../shared/protocol.js';
import type { LoggedEvent, StageView, WorktreeStatus } from '../../shared/types.js';
import { MergeBar, type MergeBarProps } from '../../web/chat/MergeBar.js';
import { useAppStore } from '../../web/state/store.js';
import { wsClient } from '../../web/state/wsClient.js';

const props: MergeBarProps = {
  sessionId: 'session-1',
  checkout: { kind: 'worktree', repo: '/repo', path: '/worktree', branch: 'ai/feature', base: 'main' },
  status: 'idle',
  events: [],
  stages: [],
};

const preview = {
  ok: true,
  previewId: 'reviewed-preview',
  summary: {
    base: 'main',
    branch: 'ai/feature',
    commitCount: 2,
    changedFileCount: 1,
    commits: [{ hash: '4b25196', subject: 'Refine retries' }, { hash: 'beab51c', subject: 'Add shared helper' }],
  },
} satisfies WorktreeMergePreview;

function worktreeStatus(unmergedCommits: number): WorktreeStatus {
  return {
    isWorktree: true,
    exists: true,
    dirty: false,
    unmerged: unmergedCommits > 0,
    dirtyFiles: [],
    unmergedCommits,
    checkoutUnmergedCommits: unmergedCommits,
  };
}

function routeFetch(status: WorktreeStatus, mergePreview: WorktreeMergePreview = preview) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    return Response.json(url.endsWith('/worktree-status') ? status : mergePreview);
  });
}

const mergedEvent: LoggedEvent = {
  seq: 1,
  at: '2026-12-01T10:00:00.000Z',
  dir: 'app',
  kind: 'merge',
  payload: { branch: 'ai/feature', base: 'main', commit: 'abc1234def' },
};

function stage(id: string, status: StageView['status'], workspaceKept = false): StageView {
  return { id, status, workspaceKept, repo: '/worktree', title: id, task: null, reason: null, rounds: [], skipped: [], files: [] };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useAppStore.setState(useAppStore.getInitialState(), true);
});

it('reviews commits and current stage warnings, and sends only an explicit confirmation', async () => {
  const fetchPreview = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(preview));
  const send = vi.spyOn(wsClient, 'send').mockReturnValue('merge-request');
  const { rerender } = render(
    <MergeBar {...props} stages={[stage('failed', 'failed'), stage('kept', 'failed', true), stage('active', 'running')]} />,
  );

  const trigger = screen.getByRole('button', { name: 'Merge into main' });
  fireEvent.click(trigger);
  const dialog = within(screen.getByRole('dialog', { name: 'Review merge into main' }));
  expect(await dialog.findByText('2 commits · 1 file')).toBeTruthy();
  expect(dialog.getByText('ai/feature → main')).toBeTruthy();
  expect(dialog.getByText('Refine retries')).toBeTruthy();
  expect(dialog.getByText('Add shared helper')).toBeTruthy();
  expect(dialog.getByText('1 stage failed.')).toBeTruthy();
  expect(dialog.getByText('1 stage kept changes in a private workspace.')).toBeTruthy();
  expect(dialog.getByText('1 stage is still running.')).toBeTruthy();
  expect(fetchPreview).toHaveBeenCalledWith('/api/sessions/session-1/merge-preview', expect.objectContaining({ method: 'POST' }));
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(send).not.toHaveBeenCalled();

  rerender(<MergeBar {...props} />);
  fireEvent.click(trigger);
  const confirmation = await within(screen.getByRole('dialog')).findByRole('button', { name: 'Merge into main' });
  fireEvent.click(confirmation);
  expect(send).toHaveBeenCalledExactlyOnceWith({
    type: 'worktree.merge', sessionId: props.sessionId, previewId: preview.previewId,
  });
});

it('shows nothing to merge without enabling confirmation or cleanup', async () => {
  routeFetch(worktreeStatus(0), {
    ok: true,
    nothingToMerge: true,
    summary: { ...preview.summary, commitCount: 0, changedFileCount: 0, commits: [] },
  });
  const send = vi.spyOn(wsClient, 'send');
  render(<MergeBar {...props} />);

  fireEvent.click(screen.getByRole('button', { name: 'Merge into main' }));
  const dialog = within(screen.getByRole('dialog'));
  expect(await dialog.findByText('Nothing to merge')).toBeTruthy();
  expect(dialog.queryByRole('button', { name: 'Merge into main' })).toBeNull();
  fireEvent.click(dialog.getByRole('button', { name: 'Close' }));
  expect(screen.getByRole('status').textContent).toBe('Nothing to merge');
  expect(screen.queryByText(/^Merged into/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Remove worktree and branch' })).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it('offers Merge again when commits land after an earlier merge', async () => {
  routeFetch(worktreeStatus(2));
  const send = vi.spyOn(wsClient, 'send').mockReturnValue('second-merge');
  render(<MergeBar {...props} events={[mergedEvent]} />);

  const trigger = await screen.findByRole('button', { name: 'Merge into main' });
  expect(screen.queryByRole('button', { name: 'Remove worktree and branch' })).toBeNull();
  fireEvent.click(trigger);
  const confirmation = await within(screen.getByRole('dialog')).findByRole('button', { name: 'Merge into main' });
  expect((confirmation as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(confirmation);
  expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'worktree.merge', sessionId: props.sessionId, previewId: preview.previewId });
  expect(screen.getByRole('button', { name: 'Merging...' })).toBeTruthy();
});

it('offers Remove after a merge with nothing left, and shows a refused removal in the bar', async () => {
  routeFetch(worktreeStatus(0));
  vi.spyOn(wsClient, 'send').mockReturnValue('remove-request');
  render(<MergeBar {...props} events={[mergedEvent]} />);

  fireEvent.click(await screen.findByRole('button', { name: 'Remove worktree and branch' }));
  expect(screen.getByText('abc1234')).toBeTruthy();
  act(() => useAppStore.getState().handleServerEvent({
    type: 'command.error',
    requestId: 'remove-request',
    message: 'Worktree has unmerged commits',
  }));
  await waitFor(() => expect(screen.getByTestId('merge-feedback').textContent).toContain('Worktree has unmerged commits'));
  expect(useAppStore.getState().errorByView).toEqual({});
  expect(screen.getByRole('button', { name: 'Remove worktree and branch' })).toBeTruthy();
});
