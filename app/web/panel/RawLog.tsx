import { useMemo, useState } from 'react';
import type { LoggedEvent } from '../../shared/types.js';

export interface RawLogProps {
  events: LoggedEvent[];
}

const DIR_LABEL: Record<LoggedEvent['dir'], string> = {
  in: 'received',
  out: 'sent',
  app: 'system',
};

const DIR_STYLE: Record<LoggedEvent['dir'], string> = {
  in: 'bg-accent/15 text-accent',
  out: 'bg-ok/15 text-ok',
  app: 'bg-warn/15 text-warn',
};

function formatTime(at: string): string {
  const ms = Date.parse(at);
  if (!Number.isFinite(ms)) {
    return '';
  }
  const date = new Date(ms);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function serializePayload(payload: unknown): string {
  try {
    return JSON.stringify(payload, null, 2);
  } catch {
    return String(payload);
  }
}

export function RawLog({ events }: RawLogProps) {
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});

  const filtered = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) {
      return events;
    }
    return events.filter((event) => {
      if (event.kind.toLowerCase().includes(trimmed)) {
        return true;
      }
      if (event.dir.toLowerCase().includes(trimmed) || DIR_LABEL[event.dir].includes(trimmed)) {
        return true;
      }
      if (String(event.seq).includes(trimmed)) {
        return true;
      }
      try {
        return JSON.stringify(event.payload).toLowerCase().includes(trimmed);
      } catch {
        return false;
      }
    });
  }, [events, query]);

  const toggle = (seq: number): void => {
    setExpanded((prev) => ({ ...prev, [seq]: !prev[seq] }));
  };

  return (
    <section className="flex min-h-0 flex-1 flex-col px-3 py-3 text-[12px]">
      <div className="mb-2 flex items-center gap-2">
        <input
          type="search"
          aria-label="Filter protocol events"
          placeholder="Filter events…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="w-full rounded-[8px] border border-line2 bg-win px-2.5 py-1.5 text-[12px] text-text placeholder:text-dim focus:border-accent focus:outline-none"
        />
      </div>

      <div className="mb-2 text-[11px] text-dim">
        {filtered.length} of {events.length} {events.length === 1 ? 'event' : 'events'}
      </div>

      {filtered.length === 0 ? (
        <p className="m-0 text-muted">
          {events.length === 0 ? 'No events yet.' : 'No matching events.'}
        </p>
      ) : (
        <div className="space-y-1">
          {filtered.map((event) => {
            const isOpen = Boolean(expanded[event.seq]);
            return (
              <div
                key={event.seq}
                className="overflow-hidden rounded-[8px] border border-line bg-win"
              >
                <button
                  type="button"
                  aria-expanded={isOpen}
                  onClick={() => toggle(event.seq)}
                  className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left hover:bg-panel2/60"
                >
                  <span className="shrink-0 font-mono text-[10.5px] text-dim">#{event.seq}</span>
                  <span
                    className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${DIR_STYLE[event.dir]}`}
                  >
                    {DIR_LABEL[event.dir]}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-text">
                    {event.kind}
                  </span>
                  <span className="shrink-0 font-mono text-[10.5px] text-dim">
                    {formatTime(event.at)}
                  </span>
                </button>
                {isOpen && (
                  <pre className="m-0 max-h-[260px] overflow-auto border-t border-line bg-panel px-2.5 py-2 font-mono text-[11px] leading-[1.4] whitespace-pre-wrap break-all text-muted">
                    {serializePayload(event.payload)}
                  </pre>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
