import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { WorktreeMergePreview } from '../../shared/protocol.js';
import type { StageView } from '../../shared/types.js';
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

function stage(id: string, status: StageView['status'], workspaceKept = false): StageView {
  return { id, status, workspaceKept, repo: '/worktree', title: id, task: null, reason: null, rounds: [], skipped: [], files: [] };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useAppStore.setState({ worktreePendingBySession: {}, worktreeResultBySession: {}, worktreeErrorBySession: {} });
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
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
    ok: true,
    nothingToMerge: true,
    summary: { ...preview.summary, commitCount: 0, changedFileCount: 0, commits: [] },
  } satisfies WorktreeMergePreview));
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
