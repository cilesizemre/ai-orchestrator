import { useState } from 'react';
import type { ToolCallView } from './timeline.js';

export interface ToolRowProps {
  call: ToolCallView;
}

const KIND_ICON: Record<string, string> = {
  read: '◇',
  search: '⌕',
  fetch: '⇣',
  edit: '✎',
  delete: '✕',
  move: '⇄',
  execute: '$',
  think: '◎',
};

function formatDuration(startedAt: string, endedAt: string | null): string | null {
  if (!endedAt) {
    return null;
  }
  const start = Date.parse(startedAt);
  const end = Date.parse(endedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    return null;
  }
  const ms = end - start;
  if (ms < 1000) {
    return `${ms}ms`;
  }
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatInput(input: unknown): string | null {
  if (input === null || input === undefined) {
    return null;
  }
  if (typeof input === 'string') {
    return input.length > 0 ? input : null;
  }
  if (typeof input === 'object' && !Array.isArray(input) && Object.keys(input).length === 0) {
    return null;
  }
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return String(input);
  }
}

export function ToolRow({ call }: ToolRowProps) {
  const [open, setOpen] = useState(false);
  const icon = KIND_ICON[call.kind] ?? '•';
  const duration = formatDuration(call.startedAt, call.endedAt);
  const formattedInput = formatInput(call.input);

  return (
    <div className="rounded-[8px] border border-line bg-panel">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[12.5px] text-muted hover:text-text"
      >
        <span className="shrink-0 font-mono text-dim">{icon}</span>
        <span className="min-w-0 flex-1 truncate text-text">{call.title}</span>
        {call.status === 'pending' || call.status === 'in_progress' ? (
          <span className="shrink-0 rounded-full bg-accent/15 px-1.5 py-0.5 text-[11px] font-medium text-accent">
            running
          </span>
        ) : call.status === 'stopped' ? (
          <span className="shrink-0 rounded-full bg-warn/15 px-1.5 py-0.5 text-[11px] font-medium text-warn">
            stopped
          </span>
        ) : call.status === 'failed' ? (
          <span className="shrink-0 rounded-full bg-err/15 px-1.5 py-0.5 text-[11px] font-medium text-err">
            failed
          </span>
        ) : (
          <span className="shrink-0 text-[11.5px] text-ok" aria-label="completed">
            ✓
          </span>
        )}
        {duration && <span className="shrink-0 font-mono text-[11px] text-dim">{duration}</span>}
        <span className="shrink-0 text-dim">{open ? '▾' : '▸'}</span>
      </button>

      {open && (
        <div className="space-y-2 border-t border-line px-3 py-2 text-[12px]">
          {formattedInput !== null && (
            <div>
              <div className="mb-1 text-[10.5px] uppercase tracking-[0.06em] text-dim">Input</div>
              <pre className="m-0 max-h-56 overflow-auto rounded-[6px] bg-win p-2 font-mono text-[11.5px] whitespace-pre-wrap break-words text-muted">
                {formattedInput}
              </pre>
            </div>
          )}
          <div>
            <div className="mb-1 text-[10.5px] uppercase tracking-[0.06em] text-dim">Output</div>
            <pre
              data-testid={`tool-output-${call.id}`}
              className="m-0 max-h-72 overflow-auto rounded-[6px] bg-win p-2 font-mono text-[11.5px] whitespace-pre-wrap break-words text-text"
            >
              {call.output || (call.status === 'pending' || call.status === 'in_progress' ? 'Running...' : '(empty)')}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}
