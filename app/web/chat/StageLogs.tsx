import { useEffect, useId, useRef, useState } from 'react';
import { implementerRouteKey } from '../../shared/implementerRoutes.js';
import type { StageLogEvent } from '../../shared/stageLogs.js';
import type { StageView } from '../../shared/types.js';
import { formatAccountRoute } from '../format.js';
import { useDialogEscapeLayer } from '../layout/escapeStack.js';
import { apiFetch } from '../state/serverAuth.js';

const BUTTON_STYLE = 'rounded-[8px] border border-line2 bg-panel2 px-2.5 py-0.5 text-[12px] font-medium text-text hover:border-accent';
const OUTPUT_STYLE = 'm-0 whitespace-pre-wrap wrap-anywhere font-mono text-[12px] leading-relaxed';

async function readStageLog(
  sessionId: string,
  stageId: string,
  round: number,
  signal: AbortSignal,
  onEvent: (event: StageLogEvent) => void,
): Promise<void> {
  const response = await apiFetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/stages/${encodeURIComponent(stageId)}/logs?round=${round}`,
    { signal },
  );
  if (!response.ok) {
    const body: { error?: string } = await response.json().catch(() => ({}));
    throw new Error(body.error || `Could not open the stage log (${response.status}).`);
  }
  if (!response.body) throw new Error('The server did not send a stage log stream.');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let remainder = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) throw new Error('The stage log stream ended unexpectedly.');
      const lines = (remainder + decoder.decode(value, { stream: true })).split('\n');
      remainder = lines.pop()!;
      for (const line of lines) {
        const event = JSON.parse(line) as StageLogEvent;
        onEvent(event);
        if (event.type === 'end') return;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function StageLogOutput({ sessionId, stageId, round, onReload }: {
  sessionId: string;
  stageId: string;
  round: number;
  onReload: () => void;
}) {
  const [log, setLog] = useState({ stdout: '', stderr: '', following: false, done: false, error: null as string | null });
  const output = useRef<HTMLElement>(null);
  const stickToBottom = useRef(true);

  useEffect(() => {
    const controller = new AbortController();
    void readStageLog(sessionId, stageId, round, controller.signal, (event) => {
      if (controller.signal.aborted) return;
      setLog((current) => {
        switch (event.type) {
          case 'start': return { ...current, following: event.following };
          case 'stdout': return { ...current, stdout: current.stdout + event.text };
          case 'stderr': return { ...current, stderr: current.stderr + event.text };
          case 'end': return { ...current, done: true, error: event.error };
        }
      });
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      const message = error instanceof Error ? error.message : 'Could not read the stage log.';
      setLog((current) => ({ ...current, done: true, error: message }));
    });
    return () => controller.abort();
  }, [sessionId, stageId, round]);

  useEffect(() => {
    const pane = output.current;
    if (log.following && stickToBottom.current && pane) pane.scrollTop = pane.scrollHeight;
  }, [log.following, log.stdout, log.stderr]);

  return (
    <>
      <p role="status" className="m-0 shrink-0 text-[12px] text-muted">
        {log.done ? log.error ? '' : 'Log loaded.' : log.following ? `Following round ${round}…` : 'Loading stage log…'}
      </p>
      {log.error && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 text-[12px]">
          <p role="alert" className="m-0 text-err">{log.error}</p>
          <button type="button" onClick={onReload} className={BUTTON_STYLE}>Reload log</button>
        </div>
      )}
      <section
        ref={output}
        aria-label="Round log output"
        tabIndex={0}
        onScroll={(event) => {
          const { scrollHeight, clientHeight, scrollTop } = event.currentTarget;
          stickToBottom.current = scrollHeight - clientHeight - scrollTop < 24;
        }}
        className="min-h-20 min-w-0 flex-1 overflow-auto rounded-[8px] border border-line bg-win p-3 focus-visible:outline-2 focus-visible:outline-accent"
      >
        <pre className={OUTPUT_STYLE}>{log.stdout}</pre>
        {log.stderr && (
          <div className="mt-2.5 border-t border-line pt-2.5 text-err">
            <h3 className="mb-1 text-[12px] font-medium">CLI diagnostics</h3>
            <pre className={OUTPUT_STYLE}>{log.stderr}</pre>
          </div>
        )}
      </section>
    </>
  );
}

function StageLogDialog({ sessionId, stage, initialRound, onClose }: {
  sessionId: string;
  stage: StageView;
  initialRound: number;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const roundPicker = useRef<HTMLSelectElement>(null);
  const titleId = useId();
  const [round, setRound] = useState(initialRound);
  const [attempt, setAttempt] = useState(0);
  useDialogEscapeLayer(dialogRef);

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    roundPicker.current?.focus();
    return () => dialog?.close();
  }, []);

  const dismiss = () => {
    dialogRef.current?.close();
    onClose();
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onCancel={(event) => { event.preventDefault(); dismiss(); }}
      className="m-auto h-[72dvh] w-[calc(100%_-_2rem)] max-w-[800px] rounded-[12px] border border-line2 bg-panel p-0 text-text shadow-xl backdrop:bg-black/60"
    >
      <div className="flex h-full min-h-0 flex-col gap-3 p-4">
        <header className="flex shrink-0 justify-between gap-3">
          <div className="min-w-0">
            <h2 id={titleId} className="m-0 text-[15px] font-semibold">Stage log</h2>
            <p className="m-0 truncate text-[12px] text-muted" title={stage.title}>{stage.title}</p>
          </div>
          <button type="button" className={`${BUTTON_STYLE} self-start`} onClick={dismiss}>Close</button>
        </header>
        <label className="flex shrink-0 items-center gap-2 text-[12px] font-medium">
          Round
          <select
            ref={roundPicker}
            value={round}
            onChange={(event) => setRound(Number(event.target.value))}
            className="min-w-0 rounded-[8px] border border-line2 bg-panel2 px-2 py-1 text-text"
          >
            {stage.rounds.map((entry) => (
              <option key={entry.n} value={entry.n} title={entry.subscriptionId ? implementerRouteKey(entry) : undefined}>
                Round {entry.n} · {formatAccountRoute(entry.backend, entry.subscriptionId, entry.accountName)}
              </option>
            ))}
          </select>
        </label>
        <StageLogOutput
          key={`${round}:${attempt}`}
          sessionId={sessionId}
          stageId={stage.id}
          round={round}
          onReload={() => {
            roundPicker.current?.focus();
            setAttempt((current) => current + 1);
          }}
        />
      </div>
    </dialog>
  );
}

export function StageLogs({ sessionId, stage }: { sessionId: string; stage: StageView }) {
  const [open, setOpen] = useState(false);
  const latest = stage.rounds.at(-1);
  if (!latest) return null;

  return (
    <>
      <button type="button" aria-haspopup="dialog" className={BUTTON_STYLE} onClick={() => setOpen(true)}>
        Logs
      </button>
      {open && <StageLogDialog sessionId={sessionId} stage={stage} initialRound={latest.n} onClose={() => setOpen(false)} />}
    </>
  );
}
