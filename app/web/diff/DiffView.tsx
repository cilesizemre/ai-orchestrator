import { useEffect, useMemo, useState } from 'react';
import type { DiffHunk, DiffLine, FileDiff, StagePatchResponse } from '../../shared/types.js';

export type DiffMode = 'unified' | 'split';

export interface DiffViewProps {
  stageId: string;
  title?: string;
  initialFiles?: FileDiff[];
  onClose: () => void;
}

interface SplitRow {
  left: DiffLine | null;
  right: DiffLine | null;
}

const FILE_STATUS_STYLE: Record<FileDiff['status'], string> = {
  added: 'bg-ok/15 text-ok',
  modified: 'bg-accent/15 text-accent',
  deleted: 'bg-err/15 text-err',
};

function buildSplitRows(hunk: DiffHunk): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  const lines = hunk.lines;

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.kind === 'context') {
      rows.push({ left: line, right: line });
      i += 1;
      continue;
    }

    const dels: DiffLine[] = [];
    const adds: DiffLine[] = [];
    while (i < lines.length && lines[i]!.kind !== 'context') {
      const cur = lines[i]!;
      if (cur.kind === 'del') {
        dels.push(cur);
      } else {
        adds.push(cur);
      }
      i += 1;
    }

    const count = Math.max(dels.length, adds.length);
    for (let j = 0; j < count; j += 1) {
      rows.push({
        left: dels[j] ?? null,
        right: adds[j] ?? null,
      });
    }
  }

  return rows;
}

function FileDiffSection({ file, mode }: { file: FileDiff; mode: DiffMode }) {
  const [open, setOpen] = useState(true);

  return (
    <div className="min-w-0 overflow-hidden rounded-[10px] border border-line bg-panel">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="flex w-full items-center gap-2 border-b border-line bg-panel2/60 px-3 py-2 text-left text-[12.5px] hover:bg-panel2"
      >
        <span className="shrink-0 text-dim">{open ? '▾' : '▸'}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-text">{file.path}</span>
        <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${FILE_STATUS_STYLE[file.status]}`}>
          {file.status}
        </span>
        <span className="shrink-0 font-mono text-[11.5px] text-ok">+{file.added}</span>
        <span className="shrink-0 font-mono text-[11.5px] text-err">−{file.removed}</span>
      </button>

      {open && (
        <div className="overflow-x-auto bg-win font-mono text-[12px] leading-[1.45]">
          {file.binary ? (
            <div className="px-3 py-2 text-muted">Binary file changed</div>
          ) : file.hunks.length === 0 ? (
            <div className="px-3 py-2 text-muted">No line changes</div>
          ) : mode === 'unified' ? (
            <table className="w-full border-collapse">
              <tbody>
                {file.hunks.map((hunk, hunkIdx) => (
                  <FragmentHunkUnified key={`${file.path}-u-${hunkIdx}`} hunk={hunk} />
                ))}
              </tbody>
            </table>
          ) : (
            <table className="w-full table-fixed border-collapse">
              <tbody>
                {file.hunks.map((hunk, hunkIdx) => (
                  <FragmentHunkSplit key={`${file.path}-s-${hunkIdx}`} hunk={hunk} />
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  );
}

function FragmentHunkUnified({ hunk }: { hunk: DiffHunk }) {
  return (
    <>
      <tr className="bg-panel2/80 text-dim">
        <td colSpan={4} className="px-2.5 py-1 text-[11.5px]">
          {hunk.header}
        </td>
      </tr>
      {hunk.lines.map((line, idx) => {
        const rowClass =
          line.kind === 'add'
            ? 'bg-ok/12 text-ok'
            : line.kind === 'del'
              ? 'bg-err/12 text-err'
              : 'text-text';
        const sign = line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' ';
        return (
          <tr key={idx} className={rowClass}>
            <td className="w-10 select-none border-r border-line/60 px-2 py-0.5 text-right text-[11px] text-dim">
              {line.oldLine ?? ''}
            </td>
            <td className="w-10 select-none border-r border-line/60 px-2 py-0.5 text-right text-[11px] text-dim">
              {line.newLine ?? ''}
            </td>
            <td className="w-5 select-none px-1.5 py-0.5 text-center">{sign}</td>
            <td className="px-2 py-0.5 whitespace-pre-wrap break-all">{line.text}</td>
          </tr>
        );
      })}
    </>
  );
}

function FragmentHunkSplit({ hunk }: { hunk: DiffHunk }) {
  const rows = useMemo(() => buildSplitRows(hunk), [hunk]);

  return (
    <>
      <tr className="bg-panel2/80 text-dim">
        <td colSpan={4} className="px-2.5 py-1 text-[11.5px]">
          {hunk.header}
        </td>
      </tr>
      {rows.map((row, idx) => {
        const leftClass =
          row.left?.kind === 'del' ? 'bg-err/12 text-err' : row.left ? 'text-text' : 'bg-panel/40';
        const rightClass =
          row.right?.kind === 'add' ? 'bg-ok/12 text-ok' : row.right ? 'text-text' : 'bg-panel/40';
        return (
          <tr key={idx}>
            <td
              className={`w-10 select-none border-r border-line/60 px-2 py-0.5 text-right text-[11px] text-dim ${leftClass}`}
            >
              {row.left?.oldLine ?? ''}
            </td>
            <td className={`w-1/2 border-r border-line px-2 py-0.5 whitespace-pre-wrap break-all ${leftClass}`}>
              {row.left ? row.left.text : ''}
            </td>
            <td
              className={`w-10 select-none border-r border-line/60 px-2 py-0.5 text-right text-[11px] text-dim ${rightClass}`}
            >
              {row.right?.newLine ?? ''}
            </td>
            <td className={`w-1/2 px-2 py-0.5 whitespace-pre-wrap break-all ${rightClass}`}>
              {row.right ? row.right.text : ''}
            </td>
          </tr>
        );
      })}
    </>
  );
}

export function DiffView({ stageId, title, initialFiles, onClose }: DiffViewProps) {
  const [mode, setMode] = useState<DiffMode>('unified');
  const [files, setFiles] = useState<FileDiff[]>(initialFiles ?? []);
  const [loading, setLoading] = useState(initialFiles === undefined);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (initialFiles !== undefined) {
      setFiles(initialFiles);
      setLoading(false);
      setError(null);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);

    void fetch(`/api/stages/${encodeURIComponent(stageId)}/patch`)
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(`Could not load patch (${res.status})`);
        }
        return (await res.json()) as StagePatchResponse;
      })
      .then((data) => {
        if (!cancelled) {
          setFiles(Array.isArray(data.files) ? data.files : []);
          setLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load diff');
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [initialFiles, stageId]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose]);

  const totals = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const file of files) {
      added += file.added;
      removed += file.removed;
    }
    return { added, removed };
  }, [files]);

  return (
    <section
      data-testid="diff-view"
      className="flex min-h-0 min-w-0 w-full flex-1 flex-col overflow-hidden border-l border-line bg-win"
    >
      <header className="flex h-[52px] min-w-0 shrink-0 items-center gap-2 border-b border-line px-3">
        <span
          className="min-w-0 flex-1 truncate text-[13px] font-semibold text-text"
          title={title || stageId}
        >
          {title || stageId}
        </span>
        {!loading && !error && (
          <span className="shrink-0 font-mono text-[11.5px] text-muted">
            {files.length} {files.length === 1 ? 'file' : 'files'}{' '}
            <span className="text-ok">+{totals.added}</span>{' '}
            <span className="text-err">−{totals.removed}</span>
          </span>
        )}
        <div className="inline-flex shrink-0 overflow-hidden rounded-[8px] border border-line2 bg-panel2 text-[12px]">
          <button
            type="button"
            aria-pressed={mode === 'unified'}
            onClick={() => setMode('unified')}
            className={`px-2.5 py-1 ${mode === 'unified' ? 'bg-accent/20 font-semibold text-text' : 'text-muted hover:text-text'}`}
          >
            Unified
          </button>
          <button
            type="button"
            aria-pressed={mode === 'split'}
            onClick={() => setMode('split')}
            className={`border-l border-line2 px-2.5 py-1 ${mode === 'split' ? 'bg-accent/20 font-semibold text-text' : 'text-muted hover:text-text'}`}
          >
            Split
          </button>
        </div>
        <button
          type="button"
          data-testid="diff-close"
          title="Close diff (Esc)"
          onClick={onClose}
          className="shrink-0 rounded-[8px] border border-line2 bg-panel2 px-2.5 py-1 text-[12px] text-muted hover:border-accent hover:text-text"
        >
          × Close
        </button>
      </header>

      <div className="min-h-0 min-w-0 flex-1 space-y-3 overflow-y-auto p-4">
        {loading ? (
          <p className="text-[13px] text-muted">Loading diff...</p>
        ) : error ? (
          <p className="rounded-[8px] border border-err/45 bg-err/10 px-3 py-2 text-[12.5px] text-err">
            {error}
          </p>
        ) : files.length === 0 ? (
          <p className="text-[13px] text-muted">No diff available.</p>
        ) : (
          files.map((file) => <FileDiffSection key={file.path} file={file} mode={mode} />)
        )}
      </div>
    </section>
  );
}
