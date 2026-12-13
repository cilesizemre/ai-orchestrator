import { useMemo, useState } from 'react';
import type { ActivityFileChange, ActorId, Backend, FileNotAppliedReason, StageView } from '../../shared/types.js';
import { formatBackendName } from './panelTree.js';
import { summarizeAppliedFiles } from './sessionTotals.js';

export interface FilesProps {
  files: ActivityFileChange[];
  stages?: StageView[];
  coordinatorBackend?: Backend;
  onOpenStageDiff?: (stageId: string, title: string) => void;
}

type FileGroupMode = 'by-task' | 'all';
type FileGroup = 'applied' | FileNotAppliedReason;

const GROUP_TITLE: Record<FileGroup, string> = {
  applied: 'Applied',
  kept: 'Not applied · Work kept aside',
  refused: 'Not applied · Workspace action refused',
  foreign: 'Not applied · Unexpected model',
  discarded: 'Not applied · Discarded',
  quota: 'Not applied · Quota reached',
  interrupted: 'Not applied · Interrupted',
  running: 'Not applied · Round or edit unfinished',
  failed: 'Not applied · Stage failed',
  unconfirmed: 'Not applied · Publication unconfirmed',
};

const BACKEND_TEXT: Partial<Record<string, string>> = {
  claude: 'text-claude-text',
  opencode: 'text-opencode-text',
  agy: 'text-agy-text',
  deepseek: 'text-deepseek-text',
  codex: 'text-codex-text',
};

const STATUS_BADGE: Record<ActivityFileChange['status'], { letter: string; cls: string }> = {
  added: { letter: 'A', cls: 'bg-ok/15 text-ok' },
  modified: { letter: 'M', cls: 'bg-accent/15 text-accent' },
  deleted: { letter: 'D', cls: 'bg-err/15 text-err' },
};

function actorTextClass(actor: ActorId, coordinatorBackend?: Backend): string {
  if (actor === 'user') {
    return 'text-user';
  }
  if (actor === 'coordinator') {
    return BACKEND_TEXT[coordinatorBackend ?? 'claude'] ?? 'text-claude-text';
  }
  if (typeof actor === 'string') {
    return BACKEND_TEXT[actor] ?? 'text-muted';
  }
  return 'text-claude-text';
}

function splitPath(filePath: string): { dir: string; name: string } {
  const slash = filePath.lastIndexOf('/');
  if (slash === -1) {
    return { dir: '', name: filePath };
  }
  return {
    dir: filePath.slice(0, slash + 1),
    name: filePath.slice(slash + 1),
  };
}

function formatActorLabel(file: ActivityFileChange, coordinatorBackend?: Backend): string {
  if (file.actor === 'coordinator') {
    return formatBackendName(coordinatorBackend ?? 'claude');
  }
  if (typeof file.actor === 'string') {
    return formatBackendName(file.actor);
  }
  return file.actorLabel;
}

export function Files({ files, stages = [], coordinatorBackend, onOpenStageDiff }: FilesProps) {
  const [query, setQuery] = useState('');
  const [groupMode, setGroupMode] = useState<FileGroupMode>('by-task');

  const stageById = useMemo(() => new Map(stages.map((stage) => [stage.id, stage])), [stages]);
  const totals = useMemo(() => summarizeAppliedFiles(files), [files]);

  const filtered = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) {
      return files;
    }
    return files.filter(
      (file) =>
        file.path.toLowerCase().includes(trimmed) ||
        file.actorLabel.toLowerCase().includes(trimmed),
    );
  }, [files, query]);

  const grouped = useMemo(() => {
    const groups = new Map<FileGroup, ActivityFileChange[]>([['applied', []]]);
    for (const file of filtered) {
      const key = file.applied ? 'applied' : file.notAppliedReason ?? 'unconfirmed';
      const group = groups.get(key);
      if (group) group.push(file);
      else groups.set(key, [file]);
    }
    return [...groups].filter(([, group]) => group.length > 0);
  }, [filtered]);

  const renderFileRow = (file: ActivityFileChange, idx: number) => {
    const badge = STATUS_BADGE[file.status];
    const { dir, name } = splitPath(file.path);
    const hasLineCounts = file.added > 0 || file.removed > 0;
    const openDiff = file.stageId && file.applied && onOpenStageDiff
      ? () => onOpenStageDiff(file.stageId!, file.path)
      : undefined;

    const rowContent = (
      <>
        <span
          className={`grid h-4 w-4 shrink-0 place-items-center rounded text-[10px] font-bold ${badge.cls}`}
        >
          {badge.letter}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]" title={file.path}>
          {dir && <span className="text-dim">{dir}</span>}
          <span className="font-semibold text-text">{name}</span>
        </span>
        {hasLineCounts && (
          <span className="shrink-0 font-mono text-[11px]">
            {file.added > 0 && <span className="text-ok">+{file.added}</span>}
            {file.added > 0 && file.removed > 0 && ' '}
            {file.removed > 0 && <span className="text-err">−{file.removed}</span>}
          </span>
        )}
        {groupMode === 'all' && (
          <span
            className={`shrink-0 text-[11px] ${actorTextClass(file.actor, coordinatorBackend)}`}
            title={file.actorLabel}
          >
            {formatActorLabel(file, coordinatorBackend)}
          </span>
        )}
        {openDiff && (
          <span className="shrink-0 rounded border border-line2 bg-panel2 px-1.5 py-0.5 text-[10px] font-medium text-muted opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
            Diff →
          </span>
        )}
      </>
    );

    if (openDiff) {
      return (
        <button
          key={`${file.path}-${file.actorLabel}-${idx}`}
          type="button"
          onClick={openDiff}
          className="group flex w-full items-center gap-2 rounded-[7px] px-2 py-1.5 text-left hover:bg-panel2"
        >
          {rowContent}
        </button>
      );
    }

    return (
      <div
        key={`${file.path}-${file.actorLabel}-${idx}`}
        className="flex items-center gap-2 rounded-[7px] px-2 py-1.5"
      >
        {rowContent}
      </div>
    );
  };

  const renderTaskGroups = (group: ActivityFileChange[]) => {
    const byTask = new Map<string | null, ActivityFileChange[]>();
    for (const file of group) {
      const rows = byTask.get(file.stageId);
      if (rows) rows.push(file);
      else byTask.set(file.stageId, [file]);
    }
    return [...byTask].map(([stageId, rows]) => {
      const stage = stageId ? stageById.get(stageId) : undefined;
      const title = stage?.title ?? stageId ?? 'Direct edits';
      const first = rows[0]!;
      const actorClass = actorTextClass(first.actor, coordinatorBackend);
      const action = stage?.nextAction && rows.some((file) => !file.applied && file.round === stage.rounds.at(-1)?.n)
        ? stage.nextAction
        : null;
      return (
        <div key={stageId ?? '__direct__'} data-testid="file-task-group" className="space-y-1">
          <div className="flex items-center justify-between gap-2 px-1 text-[11px]">
            <span className="min-w-0 truncate font-semibold text-muted" title={title}>{title}</span>
            <span className={`shrink-0 font-medium ${actorClass}`}>{formatActorLabel(first, coordinatorBackend)}</span>
          </div>
          {action && <code className="block break-all px-1 text-[11px] text-muted">{action}</code>}
          <div className="space-y-0.5 rounded-[8px] border border-line bg-win/50 p-1">
            {rows.map(renderFileRow)}
          </div>
        </div>
      );
    });
  };

  return (
    <section className="flex min-h-0 flex-1 flex-col px-3 py-3 text-[12px]">
      <div className="mb-2.5 flex items-center justify-between rounded-[8px] border border-line bg-panel2/60 px-3 py-2">
        <span className="font-semibold text-text">
          {totals.fileCount} {totals.fileCount === 1 ? 'file' : 'files'} changed
        </span>
        <span className="font-mono text-[11.5px]">
          <span className="text-ok">+{totals.added}</span>{' '}
          <span className="text-err">−{totals.removed}</span>
        </span>
      </div>

      {files.length === 0 ? (
        <div className="rounded-[10px] border border-line bg-panel2/40 px-3 py-4 text-center text-[12px] text-muted">
          No changed files recorded yet.
        </div>
      ) : (
        <>
          <div className="mb-2.5 flex items-center gap-2">
            <input
              type="search"
              aria-label="Filter files"
              placeholder="Filter files…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className="min-w-0 flex-1 rounded-[8px] border border-line2 bg-win px-2.5 py-1.5 text-[12px] text-text placeholder:text-dim focus:border-accent focus:outline-none"
            />
            <div
              role="group"
              aria-label="File grouping"
              className="inline-flex shrink-0 overflow-hidden rounded-[8px] border border-line2 bg-win text-[11px]"
            >
              <button
                type="button"
                aria-pressed={groupMode === 'by-task'}
                onClick={() => setGroupMode('by-task')}
                className={`px-2 py-1.5 ${
                  groupMode === 'by-task'
                    ? 'bg-panel2 font-semibold text-text'
                    : 'text-muted hover:text-text'
                }`}
              >
                By task
              </button>
              <button
                type="button"
                aria-pressed={groupMode === 'all'}
                onClick={() => setGroupMode('all')}
                className={`border-l border-line2 px-2 py-1.5 ${
                  groupMode === 'all'
                    ? 'bg-panel2 font-semibold text-text'
                    : 'text-muted hover:text-text'
                }`}
              >
                All files
              </button>
            </div>
          </div>

          {filtered.length === 0 ? (
            <p className="m-0 px-1 text-muted">No matching files.</p>
          ) : (
            <div className="space-y-3">
              {grouped.map(([key, rows]) => (
                <section key={key} aria-label={GROUP_TITLE[key]} className="space-y-2">
                  <h3 className="m-0 px-1 text-[11px] font-semibold text-text">{GROUP_TITLE[key]}</h3>
                  {groupMode === 'by-task' ? renderTaskGroups(rows) : (
                    <div className="space-y-0.5 rounded-[8px] border border-line bg-win/50 p-1">
                      {rows.map(renderFileRow)}
                    </div>
                  )}
                </section>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}
