import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { WorktreeMergeFailureReason, WorktreeMergePreview } from '../../shared/protocol.js';
import type { Checkout, LoggedEvent, SessionStatus, StageView, WorktreeStatus } from '../../shared/types.js';
import { useDialogEscapeLayer } from '../layout/escapeStack.js';
import { useAppStore, worktreeActionPending } from '../state/store.js';
import { useWorktreeStatus } from '../state/worktreeStatus.js';
import { apiFetch } from '../state/serverAuth.js';

export interface MergeBarProps {
  sessionId: string;
  checkout: Extract<Checkout, { kind: 'worktree' }>;
  status: SessionStatus;
  events: LoggedEvent[];
  stages: StageView[];
}

const BUTTON_STYLE = 'rounded-[8px] border border-line2 bg-panel2 px-2.5 py-1 text-[12px] font-medium ' +
  'text-text hover:border-accent disabled:cursor-not-allowed disabled:opacity-50';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLiveStatus(status: SessionStatus): boolean {
  return status === 'starting' || status === 'running' || status === 'waiting';
}

function liveMergeDisabledReason(status: SessionStatus): string | null {
  if (status === 'starting') {
    return 'Wait for session to start';
  }
  if (status === 'running') {
    return 'Wait for turn to finish';
  }
  if (status === 'waiting') {
    return 'Answer permission prompt first';
  }
  return null;
}

function liveRemoveDisabledReason(status: SessionStatus): string | null {
  if (!isLiveStatus(status)) {
    return null;
  }
  return 'Close or wait for session first';
}

function formatFailureMessage(reason: WorktreeMergeFailureReason, base: string): string {
  switch (reason) {
    case 'dirty-worktree':
      return 'Worktree has uncommitted changes. Ask the coordinator to commit first.';
    case 'dirty-base':
      return `Main checkout (${base}) has uncommitted changes.`;
    case 'wrong-branch':
      return `Main checkout is not on ${base}. Switch to ${base} first.`;
    case 'merge-in-progress':
      return `A merge is already in progress in the ${base} checkout.`;
    case 'conflict':
      return `Merge conflict into ${base}. Merge was aborted.`;
    case 'stale-preview':
      return 'A branch changed after you opened the preview. Review the merge again.';
  }
}

function unmergedCommitCount(status: WorktreeStatus | null): number | null {
  const count = status?.checkoutUnmergedCommits ?? status?.unmergedCommits;
  return typeof count === 'number' ? count : null;
}

function countLabel(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

type MergePreviewState = WorktreeMergePreview | { error: string } | null;

function MergePreviewDialog({ preview, checkout, stages, disabledReason, onClose, onConfirm }: {
  preview: MergePreviewState;
  checkout: MergeBarProps['checkout'];
  stages: StageView[];
  disabledReason: string | null;
  onClose: (nothingToMerge: boolean) => void;
  onConfirm: (previewId: string) => void;
}) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  useDialogEscapeLayer(dialogRef);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => dialog?.close();
  }, []);

  const result = preview && 'ok' in preview ? preview : null;
  const summary = result?.ok ? result.summary : null;
  const previewId = result?.ok && 'previewId' in result ? result.previewId : null;
  const nothingToMerge = result?.ok === true && 'nothingToMerge' in result;
  const error = preview && 'error' in preview ? preview.error : null;
  const failure = result && !result.ok ? result : null;

  const warnings = { failed: 0, kept: 0, running: 0 };
  for (const stage of stages) {
    if (stage.status === 'running') warnings.running += 1;
    else if (stage.status === 'kept' || stage.workspaceKept || stage.reason === 'workspace_kept') warnings.kept += 1;
    else if (stage.status === 'failed') warnings.failed += 1;
  }

  function dismiss() {
    dialogRef.current?.close();
    onClose(nothingToMerge);
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onCancel={(event) => { event.preventDefault(); dismiss(); }}
      className="m-auto w-full max-w-[480px] rounded-[12px] border border-line2 bg-panel p-5 text-text shadow-xl backdrop:bg-black/60"
    >
      <div className="space-y-3">
        <h2 id={titleId} className="text-[15px] font-semibold">Review merge into {checkout.base}</h2>
        <p className="break-all font-mono text-[12px] text-muted">{summary?.branch ?? checkout.branch} → {summary?.base ?? checkout.base}</p>
        {preview === null && <p role="status" className="text-muted">Loading merge preview...</p>}
        {error && <p role="alert" className="text-err">{error}</p>}
        {failure && (
          <div role="alert" className="space-y-1 text-err">
            <p>{formatFailureMessage(failure.reason, checkout.base)}</p>
            {failure.files.length > 0 && (
              <ul className="max-h-[100px] list-inside list-disc overflow-auto break-all font-mono text-[11px]">
                {failure.files.map((file) => <li key={file}>{file}</li>)}
              </ul>
            )}
          </div>
        )}
        {summary && (nothingToMerge ? (
          <p role="status">Nothing to merge</p>
        ) : (
          <>
            <p className="font-medium">{countLabel(summary.commitCount, 'commit')} · {countLabel(summary.changedFileCount, 'file')}</p>
            <ul aria-label="Commits to merge" className="max-h-[200px] space-y-1 overflow-auto rounded-[8px] border border-line bg-panel2 p-2">
              {summary.commits.map(({ hash, subject }) => (
                <li key={hash} className="flex items-baseline gap-2">
                  <span className="shrink-0 font-mono text-[11px] text-muted">{hash}</span>
                  <span className="min-w-0 break-words">{subject || '(No commit message)'}</span>
                </li>
              ))}
            </ul>
            {summary.commitCount > summary.commits.length && (
              <p className="text-muted">Showing {summary.commits.length} of {summary.commitCount} commits</p>
            )}
          </>
        ))}
        {(warnings.failed > 0 || warnings.kept > 0 || warnings.running > 0) && (
          <div className="space-y-1 rounded-[8px] border border-warn/45 bg-warn/10 px-2.5 py-1.5 text-warn">
            {warnings.failed > 0 && <p>{countLabel(warnings.failed, 'stage')} failed.</p>}
            {warnings.kept > 0 && <p>{countLabel(warnings.kept, 'stage')} kept changes in a private workspace.</p>}
            {warnings.running > 0 && <p>{warnings.running} {warnings.running === 1 ? 'stage is' : 'stages are'} still running.</p>}
          </div>
        )}
        {disabledReason && <p className="text-muted">{disabledReason}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" autoFocus className={BUTTON_STYLE} onClick={dismiss}>
            {nothingToMerge || error || failure ? 'Close' : 'Cancel'}
          </button>
          {previewId && (
            <button
              type="button"
              className={`${BUTTON_STYLE} border-accent/60`}
              disabled={Boolean(disabledReason)}
              onClick={() => {
                dialogRef.current?.close();
                onConfirm(previewId);
              }}
            >
              Merge into {checkout.base}
            </button>
          )}
        </div>
      </div>
    </dialog>
  );
}

export function MergeBar({ sessionId, checkout, status, events, stages }: MergeBarProps) {
  const result = useAppStore((state) => state.worktreeResultBySession[sessionId]);
  const pending = useAppStore((state) => worktreeActionPending(state.requests, sessionId));
  const worktreeError = useAppStore((state) => state.worktreeErrorBySession[sessionId]);
  const sendCommand = useAppStore((state) => state.sendCommand);
  const clearWorktreeFeedback = useAppStore((state) => state.clearWorktreeFeedback);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewMergedCommit, setPreviewMergedCommit] = useState<string | null>(null);
  const [previewNoop, setPreviewNoop] = useState(false);
  const [preview, setPreview] = useState<MergePreviewState>(null);
  const previewRequest = useRef<AbortController | null>(null);
  useEffect(() => () => previewRequest.current?.abort(), []);

  const persisted = useMemo(() => {
    let mergedCommit: string | null = null;
    let removed = false;
    for (const event of events) {
      if (event.dir !== 'app' || !isRecord(event.payload)) {
        continue;
      }
      if (event.kind === 'merge' && typeof event.payload.commit === 'string' && event.payload.commit) {
        mergedCommit = event.payload.commit;
      } else if (event.kind === 'worktree.removed') {
        removed = true;
      }
    }
    return { mergedCommit, removed };
  }, [events]);

  const mergedCommit =
    result?.action === 'merge' && result.ok && result.commit ? result.commit : persisted.mergedCommit;
  const removed = (result?.action === 'remove' && result.ok) || persisted.removed;

  const live = isLiveStatus(status);
  const busy = pending !== undefined;
  const mergeReason = liveMergeDisabledReason(status);
  const removeReason = liveRemoveDisabledReason(status);
  const worktreeStatus = useWorktreeStatus(removed ? null : sessionId, `${live}:${mergedCommit ?? ''}`);
  const removableMergeCommit = unmergedCommitCount(worktreeStatus) === 0 ? mergedCommit : null;

  const handlePreview = async (): Promise<void> => {
    if (live || busy || removed) {
      return;
    }
    clearWorktreeFeedback(sessionId);
    setPreviewMergedCommit(mergedCommit);
    setPreviewNoop(false);
    setPreview(null);
    setPreviewOpen(true);

    const controller = new AbortController();
    previewRequest.current = controller;
    try {
      const response = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/merge-preview`, {
        method: 'POST',
        signal: controller.signal,
      });
      const body = (await response.json()) as WorktreeMergePreview | { error: string };
      if (!response.ok) {
        throw new Error('error' in body ? body.error : 'Could not load the merge preview.');
      }
      if (!controller.signal.aborted) setPreview(body);
    } catch (error) {
      if (!controller.signal.aborted) {
        setPreview({ error: error instanceof Error ? error.message : 'Could not load the merge preview.' });
      }
    }
  };

  const handleMerge = (previewId: string): void => {
    setPreviewOpen(false);
    if (live || busy || removed) return;
    sendCommand({ type: 'worktree.merge', sessionId, previewId }, sessionId);
  };

  const handleRemove = (): void => {
    if (live || busy || removed) {
      return;
    }
    clearWorktreeFeedback(sessionId);
    sendCommand({ type: 'worktree.remove', sessionId }, sessionId);
  };

  const failureReason = result && !result.ok && result.reason ? result.reason : null;
  const failureFiles = result && !result.ok && Array.isArray(result.files) ? result.files : [];
  const feedbackMessage = failureReason
    ? formatFailureMessage(failureReason, checkout.base)
    : worktreeError ?? null;

  return (
    <div
      data-testid="merge-bar"
      className="shrink-0 border-b border-line bg-panel px-[18px] py-2 text-[12px]"
    >
      <div className="flex flex-wrap items-center gap-2">
        {removed ? (
          <span className="text-muted">Worktree and branch removed</span>
        ) : removableMergeCommit ? (
          <>
            <span className="inline-flex items-center gap-1.5 text-ok">
              <span>Merged into {checkout.base}</span>
              <span className="font-mono text-[11px] text-muted">{removableMergeCommit.slice(0, 7)}</span>
            </span>
            <button
              type="button"
              disabled={live || busy}
              title={removeReason ?? undefined}
              onClick={handleRemove}
              className={BUTTON_STYLE}
            >
              {pending === 'remove' ? 'Removing...' : 'Remove worktree and branch'}
            </button>
            {removeReason && <span className="text-[11.5px] text-muted">{removeReason}</span>}
          </>
        ) : (
          <>
            <button
              type="button"
              aria-haspopup="dialog"
              disabled={live || busy}
              title={mergeReason ?? undefined}
              onClick={handlePreview}
              className={BUTTON_STYLE}
            >
              {pending === 'merge' ? 'Merging...' : `Merge into ${checkout.base}`}
            </button>
            {mergeReason && <span className="text-[11.5px] text-muted">{mergeReason}</span>}
            {(previewNoop || result?.nothingToMerge) && <span role="status" className="text-muted">Nothing to merge</span>}
          </>
        )}
      </div>

      {previewOpen && (
        <MergePreviewDialog
          preview={preview}
          checkout={checkout}
          stages={stages}
          disabledReason={mergeReason ?? (busy || removed || mergedCommit !== previewMergedCommit ? 'Open a new merge preview to continue' : null)}
          onClose={(nothingToMerge) => {
            previewRequest.current?.abort();
            setPreviewNoop(nothingToMerge);
            setPreviewOpen(false);
          }}
          onConfirm={handleMerge}
        />
      )}

      {feedbackMessage && (
        <div
          data-testid="merge-feedback"
          className="mt-2 flex items-start justify-between gap-2 rounded-[8px] border border-err/45 bg-err/10 px-2.5 py-1.5 text-[12px] text-err"
        >
          <div className="min-w-0 flex-1 space-y-1">
            <div>{feedbackMessage}</div>
            {failureFiles.length > 0 && (
              <div className="flex flex-wrap gap-1.5 font-mono text-[11px]">
                {failureFiles.map((file) => (
                  <span
                    key={file}
                    className="rounded border border-err/35 bg-win/60 px-1.5 py-0.5 text-text"
                  >
                    {file}
                  </span>
                ))}
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => clearWorktreeFeedback(sessionId)}
            className="shrink-0 text-[11.5px] underline"
          >
            Dismiss
          </button>
        </div>
      )}
    </div>
  );
}
