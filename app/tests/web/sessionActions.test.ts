import { describe, expect, it } from 'vitest';
import type { SessionMeta, WorktreeStatus } from '../../shared/types.js';
import {
  EMPTY_WORKTREE_STATUS,
  resolveSessionActionDialog,
} from '../../web/sidebar/sessionActions.js';

function makeSession(checkoutKind: 'current' | 'worktree'): SessionMeta {
  return {
    id: 's-1',
    title: 'Test session',
    repo: '/w/alpha',
    checkout:
      checkoutKind === 'worktree'
        ? {
            kind: 'worktree',
            path: '/w/alpha/.worktrees/ai-test',
            branch: 'ai/test',
            base: 'main',
            repo: '/w/alpha',
          }
        : { kind: 'current', path: '/w/alpha', branch: 'main' },
    team: {
      coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto' },
      implementers: [{ backend: 'opencode', maxEffort: 'high' }],
    },
    mode: 'auto',
    acpSessionId: null,
    status: 'idle',
    createdAt: '2026-11-26T10:00:00.000Z',
    updatedAt: '2026-11-26T10:00:00.000Z',
    doneAt: null,
  };
}

const CLEAN_WORKTREE: WorktreeStatus = {
  isWorktree: true,
  exists: true,
  dirty: false,
  unmerged: false,
  dirtyFiles: [],
  unmergedCommits: 0,
};

const DIRTY_WORKTREE: WorktreeStatus = {
  isWorktree: true,
  exists: true,
  dirty: true,
  unmerged: false,
  dirtyFiles: ['a.ts', 'b.ts'],
  unmergedCommits: 0,
};

const UNMERGED_WORKTREE: WorktreeStatus = {
  isWorktree: true,
  exists: true,
  dirty: false,
  unmerged: true,
  dirtyFiles: [],
  unmergedCommits: 2,
};

describe('resolveSessionActionDialog', () => {
  it('shows markDone dialog without worktree option for current checkout', () => {
    const plan = resolveSessionActionDialog(
      'markDone',
      makeSession('current'),
      EMPTY_WORKTREE_STATUS,
      undefined,
    );
    expect(plan).toEqual({
      mode: 'dialog',
      action: 'markDone',
      compactConfirm: false,
      showWorktreeOption: false,
      defaultRemoveWorktree: false,
      showRememberOption: true,
      unsafeWorktree: false,
      worktreeStatus: EMPTY_WORKTREE_STATUS,
    });
  });

  it('shows markDone dialog with worktree option unchecked by default for worktree checkout', () => {
    const plan = resolveSessionActionDialog(
      'markDone',
      makeSession('worktree'),
      CLEAN_WORKTREE,
      undefined,
    );
    expect(plan).toEqual({
      mode: 'dialog',
      action: 'markDone',
      compactConfirm: false,
      showWorktreeOption: true,
      defaultRemoveWorktree: false,
      showRememberOption: true,
      unsafeWorktree: false,
      worktreeStatus: CLEAN_WORKTREE,
    });
  });

  it('shows delete dialog with worktree option checked by default for worktree checkout', () => {
    const plan = resolveSessionActionDialog(
      'delete',
      makeSession('worktree'),
      CLEAN_WORKTREE,
      undefined,
    );
    expect(plan).toEqual({
      mode: 'dialog',
      action: 'delete',
      compactConfirm: false,
      showWorktreeOption: true,
      defaultRemoveWorktree: true,
      showRememberOption: true,
      unsafeWorktree: false,
      worktreeStatus: CLEAN_WORKTREE,
    });
  });

  it('skips dialog for remembered markDone on clean worktree', () => {
    const plan = resolveSessionActionDialog(
      'markDone',
      makeSession('worktree'),
      CLEAN_WORKTREE,
      { markDone: { removeWorktree: true } },
    );
    expect(plan).toEqual({
      mode: 'execute',
      action: 'markDone',
      removeWorktree: true,
      force: false,
    });
  });

  it('skips dialog for remembered markDone with removeWorktree false even on dirty worktree', () => {
    const plan = resolveSessionActionDialog(
      'markDone',
      makeSession('worktree'),
      DIRTY_WORKTREE,
      { markDone: { removeWorktree: false } },
    );
    expect(plan).toEqual({
      mode: 'execute',
      action: 'markDone',
      removeWorktree: false,
      force: false,
    });
  });

  it('overrides remembered markDone with removeWorktree true when worktree is dirty or unmerged', () => {
    for (const status of [DIRTY_WORKTREE, UNMERGED_WORKTREE]) {
      const plan = resolveSessionActionDialog('markDone', makeSession('worktree'), status, {
        markDone: { removeWorktree: true },
      });
      expect(plan).toEqual({
        mode: 'dialog',
        action: 'markDone',
        compactConfirm: false,
        showWorktreeOption: true,
        defaultRemoveWorktree: true,
        showRememberOption: true,
        unsafeWorktree: true,
        worktreeStatus: status,
      });
    }
  });

  it('shows compact one-click confirm for remembered delete on clean worktree', () => {
    const plan = resolveSessionActionDialog(
      'delete',
      makeSession('worktree'),
      CLEAN_WORKTREE,
      { delete: { removeWorktree: true } },
    );
    expect(plan).toEqual({
      mode: 'dialog',
      action: 'delete',
      compactConfirm: true,
      showWorktreeOption: false,
      defaultRemoveWorktree: true,
      showRememberOption: false,
      unsafeWorktree: false,
      worktreeStatus: CLEAN_WORKTREE,
    });
  });

  it('overrides remembered delete with removeWorktree true when worktree is dirty or unmerged', () => {
    for (const status of [DIRTY_WORKTREE, UNMERGED_WORKTREE]) {
      const plan = resolveSessionActionDialog('delete', makeSession('worktree'), status, {
        delete: { removeWorktree: true },
      });
      expect(plan).toEqual({
        mode: 'dialog',
        action: 'delete',
        compactConfirm: false,
        showWorktreeOption: true,
        defaultRemoveWorktree: true,
        showRememberOption: true,
        unsafeWorktree: true,
        worktreeStatus: status,
      });
    }
  });
});
