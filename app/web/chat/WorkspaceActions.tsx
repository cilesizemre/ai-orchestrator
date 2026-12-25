import { useEffect, useId, useRef, useState } from 'react';
import type { StageView } from '../../shared/types.js';
import { workspaceSelection, type WorkspaceAction, type WorkspaceResult } from '../../shared/workspace.js';
import { useDialogEscapeLayer } from '../layout/escapeStack.js';
import { useAppStore } from '../state/store.js';

type Selection = NonNullable<ReturnType<typeof workspaceSelection>>;

interface Confirmation {
  action: 'publish' | 'discard';
  selection: Selection;
  repo: string;
  foreign: boolean;
  interrupted: boolean;
}

const LABEL: Record<WorkspaceAction, string> = {
  show: 'Show changes',
  publish: 'Publish',
  discard: 'Discard',
};

const BUTTON_STYLE = 'rounded-[8px] border border-line2 bg-panel2 px-2.5 py-0.5 text-[12px] font-medium ' +
  'text-text hover:border-accent disabled:opacity-50';

function listing(stdout: string, heading: string): string | null {
  const lines = stdout.split(/\r?\n/);
  const start = lines.indexOf(`${heading}:`);
  if (start < 0) return null;
  const end = lines.findIndex((line, index) => index > start && !line.startsWith('  '));
  return lines.slice(start + 1, end < 0 ? undefined : end).map((line) => line.slice(2)).join('\n') || null;
}

function WorkspaceConfirmation({ confirmation, onCancel, onConfirm }: {
  confirmation: Confirmation;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  useDialogEscapeLayer(dialog);
  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
  }, []);
  const { action, selection, repo, foreign, interrupted } = confirmation;
  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      onCancel={(event) => { event.preventDefault(); onCancel(); }}
      className="m-auto w-full max-w-[460px] rounded-[12px] border border-line2 bg-panel p-5 text-text shadow-xl backdrop:bg-black/60"
    >
      <div className="space-y-3">
        <h2 id={titleId} className="text-[15px] font-semibold">{LABEL[action]} kept workspace?</h2>
        <p className="text-[13px] leading-relaxed text-muted">
          {action === 'publish'
            ? `Apply the kept changes from round ${selection.round} to this checkout.`
            : `Remove the private workspace for round ${selection.round} of this checkout.`}
        </p>
        <p className="break-all font-mono text-[12px]">{repo}</p>
        {foreign && <p className="text-[13px] text-warn">This round ran an unexpected model.</p>}
        {interrupted && <p className="text-[13px] text-warn">This round was interrupted and may be incomplete.</p>}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" autoFocus className={BUTTON_STYLE} onClick={onCancel}>Cancel</button>
          <button
            type="button"
            className={`${BUTTON_STYLE} ${action === 'discard' ? 'border-err/60 text-err' : 'border-accent/60'}`}
            onClick={onConfirm}
          >
            {LABEL[action]} workspace
          </button>
        </div>
      </div>
    </dialog>
  );
}

export function WorkspaceActions({ sessionId, stage }: { sessionId: string; stage: StageView }) {
  const run = useAppStore((state) => state.runWorkspaceAction);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [pending, setPending] = useState<WorkspaceAction | null>(null);
  const [feedback, setFeedback] = useState<{ action: WorkspaceAction; selection: Selection; result: WorkspaceResult } | null>(null);
  const selection = workspaceSelection(stage);
  const latest = stage.rounds.at(-1);

  async function execute(action: WorkspaceAction, selected: Selection) {
    setFeedback(null);
    setPending(action);
    const result = await run(sessionId, stage.id, {
      action, round: selected.round, guard: selected.guard, confirmed: action !== 'show',
    });
    setFeedback({ action, selection: selected, result });
    setPending(null);
  }

  function confirm(action: Confirmation['action'], selected: Selection) {
    setConfirmation({
      action, selection: selected, repo: stage.repo,
      foreign: stage.status === 'foreign' || latest?.status === 'foreign',
      interrupted: stage.status === 'interrupted' || stage.workspaceState === 'interrupted',
    });
  }

  const result = feedback?.result;
  const output = [result?.command?.stdout.trim(), result?.command?.stderr.trim()].filter(Boolean).join('\n');
  const showing = feedback?.action === 'show' && !result?.error &&
    selection?.guard === feedback.selection.guard && selection.round === feedback.selection.round;
  const reportedPaths = showing && result?.command ? listing(result.command.stdout, 'changes') : null;
  const reportedConflicts = showing && result?.command ? listing(result.command.stdout, 'conflicts') : null;

  return (
    <>
      {selection && (
        <div className="flex flex-wrap gap-2 px-2 pt-1">
          <button type="button" className={BUTTON_STYLE} disabled={Boolean(pending)}
            onClick={() => showing ? setFeedback(null) : void execute('show', selection)}>
            {showing ? 'Hide changes' : LABEL.show}
          </button>
          {!selection.needsRecovery && (
            <>
              <button type="button" className={BUTTON_STYLE} disabled={Boolean(pending)}
                onClick={() => confirm('publish', selection)}>Publish</button>
              <button type="button" className={BUTTON_STYLE} disabled={Boolean(pending)}
                onClick={() => confirm('discard', selection)}>Discard</button>
            </>
          )}
        </div>
      )}
      {pending && <p className="px-2 text-[12px]" role="status">{LABEL[pending]} in progress…</p>}
      {result?.error && (
        <div className="space-y-1 rounded-[8px] border border-err/45 bg-err/10 px-2 py-1.5">
          <p role="alert" className="text-[12px] text-err">
            {result.error}{result.command && ` (exit ${result.command.code})`}
          </p>
          {output && <pre className="max-h-[240px] overflow-auto whitespace-pre-wrap break-all text-[11px]">{output}</pre>}
        </div>
      )}
      {showing && (
        <section className="space-y-2 rounded-[8px] border border-line px-2 py-2" aria-label="Kept workspace changes">
          {reportedPaths && (
            <div className="space-y-1">
              <h3 className="text-[12px] font-semibold text-text">Changed paths</h3>
              <pre className="max-h-[160px] overflow-auto whitespace-pre-wrap break-all text-[11px]">{reportedPaths}</pre>
            </div>
          )}
          {reportedConflicts && (
            <div className="space-y-1">
              <h3 className="text-[12px] font-semibold text-warn">Recorded conflicts</h3>
              <pre className="max-h-[160px] overflow-auto whitespace-pre-wrap break-all text-[11px]">{reportedConflicts}</pre>
            </div>
          )}
          {reportedPaths ? (
            <details>
              <summary className="cursor-pointer text-[12px]">CLI details</summary>
              <pre className="max-h-[240px] overflow-auto whitespace-pre-wrap break-all py-1 text-[11px]">{output}</pre>
            </details>
          ) : <pre className="max-h-[240px] overflow-auto whitespace-pre-wrap break-all text-[11px]">{output}</pre>}
          {result?.patch?.raw ? (
            <details open={!result.patch.incomplete}>
              <summary className="cursor-pointer text-[12px]">Recorded diff for round {selection.round}</summary>
              <p className="py-1 text-[11.5px]">
                {result.patch.incomplete
                  ? 'The CLI marked this diff incomplete. The path list above comes from the current private checkout.'
                  : 'The CLI saved this diff from the private checkout. The path list above comes from the current checkout.'}
              </p>
              <pre className="max-h-[320px] overflow-auto bg-panel2 p-2 text-[11px]">{result.patch.raw}</pre>
            </details>
          ) : (
            <p className="text-[12px]">No recorded diff to display for this round. The output above shows what the CLI can inspect.</p>
          )}
        </section>
      )}
      {confirmation && (
        <WorkspaceConfirmation
          confirmation={confirmation}
          onCancel={() => setConfirmation(null)}
          onConfirm={() => {
            setConfirmation(null);
            void execute(confirmation.action, confirmation.selection);
          }}
        />
      )}
    </>
  );
}
