import { useEffect, useId, useRef, useState } from 'react';
import type { SessionMeta } from '../../shared/types.js';
import { useDialogEscapeLayer } from '../layout/escapeStack.js';
import type { SessionActionPlan } from './sessionActions.js';

export interface SessionActionDialogResult {
  removeWorktree: boolean;
  remember: boolean;
  force: boolean;
}

export interface SessionActionDialogProps {
  session: SessionMeta;
  plan: Extract<SessionActionPlan, { mode: 'dialog' }>;
  onCancel: () => void;
  onConfirm: (result: SessionActionDialogResult) => void;
}

export function SessionActionDialog({
  session,
  plan,
  onCancel,
  onConfirm,
}: SessionActionDialogProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const handledRef = useRef(false);
  useDialogEscapeLayer(dialogRef);
  const [removeWorktree, setRemoveWorktree] = useState(plan.defaultRemoveWorktree);
  const [remember, setRemember] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    handledRef.current = false;
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else {
      dialog.setAttribute('open', '');
    }
    return () => {
      handledRef.current = true;
      if (dialog.open) {
        if (typeof dialog.close === 'function') {
          dialog.close();
        } else {
          dialog.removeAttribute('open');
        }
      }
    };
  }, []);

  const handleDismiss = (): void => {
    const dialog = dialogRef.current;
    if (dialog) {
      dialog.returnValue = '';
    }
    if (handledRef.current) {
      return;
    }
    handledRef.current = true;
    onCancel();
  };

  const title = plan.action === 'markDone' ? 'Mark as done?' : 'Delete this session?';
  const sessionLabel = session.title || 'Untitled session';
  const isRunning =
    session.status === 'starting' ||
    session.status === 'running' ||
    session.status === 'waiting';

  const bodyParts: string[] = [];
  if (plan.action === 'markDone') {
    bodyParts.push(`Move "${sessionLabel}" to the Done group.`);
  } else {
    bodyParts.push(`Permanently delete "${sessionLabel}". This cannot be undone.`);
  }
  if (isRunning) {
    bodyParts.push('The running agent will be stopped.');
  }
  if (plan.compactConfirm && plan.defaultRemoveWorktree) {
    bodyParts.push('Its worktree will also be removed.');
  }

  const showSafetyWarning = plan.unsafeWorktree && removeWorktree;
  const dirtyFiles = plan.worktreeStatus.dirtyFiles;
  const dirtySample = dirtyFiles.slice(0, 3).join(', ');
  const dirtyMore = dirtyFiles.length > 3 ? ` (+${dirtyFiles.length - 3} more)` : '';
  const baseBranch = session.checkout.kind === 'worktree' ? session.checkout.base : 'base';

  const handleConfirm = (): void => {
    const effectiveRemoveWorktree = plan.showWorktreeOption
      ? removeWorktree
      : plan.defaultRemoveWorktree;
    handledRef.current = true;
    onConfirm({
      removeWorktree: effectiveRemoveWorktree,
      remember: plan.showRememberOption ? remember : false,
      force: plan.unsafeWorktree && effectiveRemoveWorktree,
    });
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onCancel={handleDismiss}
      onClose={handleDismiss}
      className="m-auto w-full max-w-[420px] rounded-[12px] border border-line2 bg-panel p-0 text-text shadow-xl backdrop:bg-black/60"
    >
      <div className="space-y-4 p-5">
        <div className="space-y-1.5">
          <h1 id={titleId} className="m-0 text-[15px] font-semibold text-text">
            {title}
          </h1>
          <p className="m-0 text-[13px] leading-relaxed text-muted">{bodyParts.join(' ')}</p>
        </div>

        {plan.showWorktreeOption && (
          <label className="flex cursor-pointer items-center gap-2 text-[13px] text-text">
            <input
              type="checkbox"
              checked={removeWorktree}
              onChange={(event) => setRemoveWorktree(event.target.checked)}
              className="h-3.5 w-3.5 accent-accent"
            />
            <span>Also remove the worktree</span>
          </label>
        )}

        {showSafetyWarning && (
          <div
            data-testid="worktree-safety-warning"
            className="space-y-1 rounded-[8px] border border-warn/50 bg-warn/10 px-3 py-2 text-[12px] text-warn"
          >
            {plan.worktreeStatus.dirty && (
              <div>
                Uncommitted changes ({dirtyFiles.length}{' '}
                {dirtyFiles.length === 1 ? 'file' : 'files'}
                {dirtySample ? `: ${dirtySample}${dirtyMore}` : ''}).
              </div>
            )}
            {plan.worktreeStatus.unmerged && (
              <div>
                {plan.worktreeStatus.unmergedCommits}{' '}
                {plan.worktreeStatus.unmergedCommits === 1 ? 'commit' : 'commits'} not merged into{' '}
                {baseBranch}.
              </div>
            )}
          </div>
        )}

        {plan.showRememberOption && (
          <label className="flex cursor-pointer items-center gap-2 text-[12.5px] text-muted">
            <input
              type="checkbox"
              checked={remember}
              onChange={(event) => setRemember(event.target.checked)}
              className="h-3.5 w-3.5 accent-accent"
            />
            <span>Remember my choice</span>
          </label>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            autoFocus={plan.action === 'delete'}
            onClick={handleDismiss}
            className="rounded-[8px] border border-line2 bg-panel2 px-3 py-1.5 text-[12.5px] font-medium text-muted hover:text-text"
          >
            Cancel
          </button>
          <button
            type="button"
            autoFocus={plan.action === 'markDone'}
            onClick={handleConfirm}
            className={
              plan.action === 'delete'
                ? 'rounded-[8px] border border-err/60 bg-err/15 px-3 py-1.5 text-[12.5px] font-medium text-err hover:bg-err/25'
                : 'rounded-[8px] border border-accent/60 bg-panel2 px-3 py-1.5 text-[12.5px] font-medium text-text hover:border-accent'
            }
          >
            {plan.action === 'markDone' ? 'Mark as done' : 'Delete'}
          </button>
        </div>
      </div>
    </dialog>
  );
}
