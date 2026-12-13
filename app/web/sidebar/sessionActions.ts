import type { SessionActionPrefs, SessionMeta, WorktreeStatus } from '../../shared/types.js';
import { requestWorktreeStatus } from '../state/worktreeStatus.js';

export type SessionActionKind = 'markDone' | 'delete';

export const EMPTY_WORKTREE_STATUS: WorktreeStatus = {
  isWorktree: false,
  exists: false,
  dirty: false,
  unmerged: false,
  dirtyFiles: [],
  unmergedCommits: 0,
};

const FALLBACK_WORKTREE_STATUS: WorktreeStatus = {
  isWorktree: true,
  exists: true,
  dirty: false,
  unmerged: false,
  dirtyFiles: [],
  unmergedCommits: 0,
};

export type SessionActionPlan =
  | {
      mode: 'execute';
      action: 'markDone';
      removeWorktree: boolean;
      force: false;
    }
  | {
      mode: 'dialog';
      action: SessionActionKind;
      compactConfirm: boolean;
      showWorktreeOption: boolean;
      defaultRemoveWorktree: boolean;
      showRememberOption: boolean;
      unsafeWorktree: boolean;
      worktreeStatus: WorktreeStatus;
    };

export function resolveSessionActionDialog(
  action: SessionActionKind,
  session: SessionMeta,
  worktreeStatus: WorktreeStatus,
  prefs: SessionActionPrefs | undefined,
): SessionActionPlan {
  const hasWorktree =
    session.checkout.kind === 'worktree' && worktreeStatus.isWorktree && worktreeStatus.exists;
  const unsafeWorktree = hasWorktree && (worktreeStatus.dirty || worktreeStatus.unmerged);
  const saved = action === 'markDone' ? prefs?.markDone : prefs?.delete;

  if (saved) {
    if (saved.removeWorktree && unsafeWorktree) {
      return {
        mode: 'dialog',
        action,
        compactConfirm: false,
        showWorktreeOption: true,
        defaultRemoveWorktree: true,
        showRememberOption: true,
        unsafeWorktree: true,
        worktreeStatus,
      };
    }
    if (action === 'markDone') {
      return {
        mode: 'execute',
        action: 'markDone',
        removeWorktree: hasWorktree ? saved.removeWorktree : false,
        force: false,
      };
    }
    return {
      mode: 'dialog',
      action: 'delete',
      compactConfirm: true,
      showWorktreeOption: false,
      defaultRemoveWorktree: hasWorktree ? saved.removeWorktree : false,
      showRememberOption: false,
      unsafeWorktree: false,
      worktreeStatus,
    };
  }

  return {
    mode: 'dialog',
    action,
    compactConfirm: false,
    showWorktreeOption: hasWorktree,
    defaultRemoveWorktree: action === 'delete' && hasWorktree,
    showRememberOption: true,
    unsafeWorktree,
    worktreeStatus,
  };
}

export async function fetchWorktreeStatus(session: SessionMeta): Promise<WorktreeStatus> {
  if (session.checkout.kind !== 'worktree') {
    return EMPTY_WORKTREE_STATUS;
  }
  try {
    return await requestWorktreeStatus(session.id);
  } catch {
    return FALLBACK_WORKTREE_STATUS;
  }
}
