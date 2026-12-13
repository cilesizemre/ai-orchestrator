import { useState } from 'react';
import { ToolRow } from './ToolRow.js';
import type { ToolCallView } from './timeline.js';

export interface ToolGroupProps {
  calls: ToolCallView[];
  label: string;
}

export function ToolGroup({ calls, label }: ToolGroupProps) {
  const [open, setOpen] = useState(false);

  return (
    <div className="rounded-[8px] border border-line bg-panel">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[12.5px] text-muted hover:text-text"
      >
        <span className="shrink-0 font-mono text-dim">◇</span>
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <span className="shrink-0 text-dim">{open ? '▾' : '▸'}</span>
      </button>

      {open && (
        <div className="space-y-1.5 border-t border-line p-2">
          {calls.map((call) => (
            <ToolRow key={call.id} call={call} />
          ))}
        </div>
      )}
    </div>
  );
}
