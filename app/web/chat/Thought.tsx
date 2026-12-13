import { useState } from 'react';

export interface ThoughtProps {
  text: string;
}

export function Thought({ text }: ThoughtProps) {
  const [open, setOpen] = useState(false);

  return (
    <div className="rounded-[8px] border border-line bg-panel/60 px-2.5 py-1.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="flex w-full items-center gap-2 text-left text-[12.5px] text-muted hover:text-text"
      >
        <span className="font-mono text-dim">{open ? '▾' : '▸'}</span>
        <span>Thought</span>
      </button>
      {open && (
        <div className="mt-1.5 border-l-2 border-line2 pl-3 text-[12.5px] leading-relaxed whitespace-pre-wrap break-words text-muted">
          {text}
        </div>
      )}
    </div>
  );
}
