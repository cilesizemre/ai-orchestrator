import { useState } from 'react';
import { implementerRouteKey } from '../../shared/implementerRoutes.js';
import { RoundNotes } from '../chat/RoundNotes.js';
import { formatRoundCost, roundProviderStatus } from '../chat/stagePresentation.js';
import type { FileChange, RoundStatus } from '../../shared/types.js';
import type {
  AttemptRow,
  CoordinatorActionItem,
  ImplementerBranch,
  PromptTreeNode,
  TreeBranchStatus,
} from './panelTree.js';
import { formatUsageLine } from './panelTree.js';
import type { UsageSummary } from './usage.js';

export interface TimelineProps {
  nodes: PromptTreeNode[];
  onViewDiff?: (stageId: string, title: string) => void;
  onJumpToApproval?: (requestId: string | null) => void;
}

const BACKEND_DOT: Partial<Record<string, string>> = {
  claude: 'bg-claude',
  opencode: 'bg-opencode',
  agy: 'bg-agy',
  deepseek: 'bg-deepseek',
  codex: 'bg-codex',
};

const BACKEND_PILL: Partial<Record<string, string>> = {
  claude: 'bg-claude/15 text-claude-text',
  opencode: 'bg-opencode/15 text-opencode-text',
  agy: 'bg-agy/15 text-agy-text',
  deepseek: 'bg-deepseek/15 text-deepseek-text',
  codex: 'bg-codex/15 text-codex-text',
};

const ROUND_STATUS_STYLE: Record<RoundStatus, string> = {
  running: 'bg-accent/15 text-accent',
  ok: 'bg-ok/15 text-ok',
  quota: 'bg-warn/15 text-warn',
  failed: 'bg-err/15 text-err',
  foreign: 'bg-err/15 text-err',
  interrupted: 'bg-warn/15 text-warn',
};

const FILE_BADGE: Record<FileChange['status'], { letter: string; cls: string }> = {
  added: { letter: 'A', cls: 'bg-ok/15 text-ok' },
  modified: { letter: 'M', cls: 'bg-accent/15 text-accent' },
  deleted: { letter: 'D', cls: 'bg-err/15 text-err' },
};

function StatusGlyph({ status }: { status: TreeBranchStatus }) {
  if (status === 'running') {
    return (
      <span className="shrink-0 text-[11px] text-accent" aria-hidden="true">
        ●
      </span>
    );
  }
  if (status === 'paused') {
    return (
      <span className="shrink-0 text-[11px] text-warn" aria-hidden="true">
        ⏸
      </span>
    );
  }
  if (status === 'neutral') {
    return (
      <span className="shrink-0 text-[11px] text-dim" aria-hidden="true">
        –
      </span>
    );
  }
  if (status === 'err') {
    return (
      <span className="shrink-0 font-bold text-[11px] text-err" aria-hidden="true">
        !
      </span>
    );
  }
  if (status === 'warn') {
    return (
      <span className="shrink-0 font-bold text-[11px] text-warn" aria-hidden="true">
        !
      </span>
    );
  }
  return (
    <span className="shrink-0 font-bold text-[11px] text-ok" aria-hidden="true">
      ✓
    </span>
  );
}

function UsageLine({ usage, testId }: { usage: UsageSummary; testId: string }) {
  const text = formatUsageLine(usage);
  if (!text) {
    return null;
  }
  return (
    <div data-testid={testId} className="px-2.5 pb-1.5 pl-7 font-mono text-[10.5px] text-dim">
      {text}
    </div>
  );
}

function attemptUsageText(attempt: AttemptRow): string | null {
  const usage = formatUsageLine({
    durationMs: attempt.durationMs,
    tokens: attempt.tokenTotal,
    costUsd: null,
  });
  return [usage, formatRoundCost(attempt)].filter(Boolean).join(' · ') || null;
}

function defaultImplExpanded(impl: ImplementerBranch): boolean {
  return (
    impl.status === 'running' ||
    impl.status === 'warn' ||
    impl.status === 'err' ||
    impl.hasOverLimit ||
    impl.beforeResume.length > 0 ||
    impl.nextAction !== null
  );
}

function CoordinatorActionRow({ action }: { action: CoordinatorActionItem }) {
  const icon =
    action.kind === 'edit'
      ? '✎'
      : action.kind === 'read'
        ? '◦'
        : action.kind === 'subagent'
          ? '◈'
          : action.kind === 'approval'
            ? '✓'
            : '›';
  const iconCls =
    action.status === 'err'
      ? 'text-err'
      : action.status === 'warn'
        ? 'text-warn'
        : action.status === 'running'
          ? 'text-accent'
          : 'text-ok';

  return (
    <div className="flex items-start gap-1.5 py-0.5 text-[11.5px]">
      <span className={`shrink-0 ${iconCls}`} aria-hidden="true">
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5 text-text">
          <span className="truncate">{action.label}</span>
          {action.stopped && <span className="text-warn">stopped</span>}
          {action.model && (
            <span className="rounded bg-panel2 px-1 py-0.5 font-mono text-[10px] text-muted">
              {action.model}
            </span>
          )}
          {action.effort && (
            <span className="rounded bg-panel2 px-1 py-0.5 font-mono text-[10px] text-dim">
              {action.effort}
            </span>
          )}
        </div>
        {action.detail && (
          <div className="truncate font-mono text-[10.5px] text-dim" title={action.detail}>
            {action.detail}
          </div>
        )}
      </div>
    </div>
  );
}

function Attempt({ attempt }: { attempt: AttemptRow }) {
  const usage = attemptUsageText(attempt);
  const provider = roundProviderStatus(attempt);
  return (
    <div className="space-y-1">
      <div
        data-over-limit={attempt.overLimit ? 'true' : 'false'}
        className={`flex flex-wrap items-center gap-1.5 rounded-[6px] px-1.5 py-1 text-[11px] ${
          attempt.overLimit ? 'border border-err/50 bg-err/12 text-err' : 'bg-panel/70 text-muted'
        }`}
      >
        <span
          className={`rounded-full px-1.5 py-0.5 text-[9.5px] font-semibold ${ROUND_STATUS_STYLE[attempt.status]}`}
        >
          {attempt.status}
        </span>
        <span className="font-medium text-text">Attempt {attempt.n}</span>
        <span className="inline-flex items-center gap-1 text-text" title={attempt.subscriptionId ? implementerRouteKey(attempt) : undefined}>
          <span
            className={`h-1.5 w-1.5 rounded-full ${BACKEND_DOT[attempt.backend] ?? 'bg-dim'}`}
            aria-hidden="true"
          />
          <span>{attempt.backendLabel}</span>
        </span>
        {attempt.model && <span className="font-mono text-[10.5px]">{attempt.model}</span>}
        {attempt.effortText && (
          <span className="font-mono text-[10.5px]">{attempt.effortText}</span>
        )}
        {attempt.overLimit && (
          <span className="rounded-full bg-err/20 px-1.5 py-0.5 text-[9.5px] font-semibold text-err">
            over limit
          </span>
        )}
        {usage && (
          <span className="ml-auto font-mono text-[10.5px] text-dim">
            {usage}
          </span>
        )}
      </div>
      {attempt.actualModels && <div className="px-2 text-[11px] text-dim">Ran {attempt.actualModels}</div>}
      {provider && <div className="px-2 text-[11px] text-dim">{provider}</div>}
      <RoundNotes notes={attempt.notes} />
    </div>
  );
}

function ImplementerBranchCard({
  impl,
  isOpen,
  onToggle,
  onViewDiff,
}: {
  impl: ImplementerBranch;
  isOpen: boolean;
  onToggle: () => void;
  onViewDiff?: (stageId: string, title: string) => void;
}) {
  const borderCls =
    impl.status === 'err'
      ? 'border-err/45'
      : impl.status === 'warn' || impl.hasOverLimit
        ? 'border-warn/45'
        : impl.status === 'running'
          ? 'border-accent/45'
          : 'border-line2';

  const canOpenDiff = Boolean(impl.stageId && impl.canViewDiff && onViewDiff && (impl.files.length > 0 || impl.status !== 'running'));

  return (
    <div
      data-testid="implementer-branch"
      className={`overflow-hidden rounded-[8px] border bg-win/80 ${borderCls}`}
    >
      <div className="flex items-center gap-1.5 px-2.5 py-1.5">
        <button
          type="button"
          aria-expanded={isOpen}
          onClick={onToggle}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        >
          <span className="shrink-0 text-[10px] text-dim">{isOpen ? '▾' : '▸'}</span>
          <StatusGlyph status={impl.status} />
          <span
            title={impl.backend && impl.subscriptionId
              ? implementerRouteKey({ backend: impl.backend, subscriptionId: impl.subscriptionId }) : undefined}
            className={`inline-flex max-w-[70%] shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-semibold ${
              (impl.backend && BACKEND_PILL[impl.backend]) ?? 'bg-panel2 text-muted'
            }`}
          >
            {impl.backend && (
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${BACKEND_DOT[impl.backend] ?? 'bg-dim'}`}
                aria-hidden="true"
              />
            )}
            <span className="truncate">{impl.backendLabel}</span>
          </span>
          <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-text" title={impl.title}>
            {impl.title}
          </span>
        </button>

        {canOpenDiff && impl.stageId && onViewDiff && (
          <button
            type="button"
            onClick={() => onViewDiff(impl.stageId!, impl.title)}
            className="shrink-0 rounded-[6px] border border-line2 bg-panel2 px-1.5 py-0.5 text-[10.5px] font-medium text-text hover:border-accent"
          >
            Diff
          </button>
        )}
      </div>

      <div className="px-2.5 pb-1 pl-7 text-[10.5px] text-muted">
        {impl.statusLabel}{impl.toolStopped && ' · Tool stopped'}
      </div>
      <UsageLine usage={impl.usage} testId="implementer-usage" />

      {isOpen && (
        <div className="space-y-2 border-t border-line/70 px-2.5 py-2 text-[11.5px]">
          {impl.notices.length > 0 && (
            <div className="space-y-1">
              {impl.notices.map((notice, idx) => (
                <div
                  key={idx}
                  className={`rounded-[6px] border px-2 py-1 text-[11px] ${
                    impl.hasOverLimit || impl.status === 'err'
                      ? 'border-err/40 bg-err/10 text-err'
                      : 'border-warn/40 bg-warn/10 text-warn'
                  }`}
                >
                  ⚠ {notice}
                </div>
              ))}
            </div>
          )}

          {impl.files.length > 0 && (
            <div className="space-y-0.5">
              {impl.files.map((file) => {
                const badge = FILE_BADGE[file.status];
                const content = (
                  <>
                    <span
                      className={`grid h-4 w-4 shrink-0 place-items-center rounded text-[9.5px] font-bold ${badge.cls}`}
                    >
                      {badge.letter}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-text" title={file.path}>
                      {file.path}
                    </span>
                    {(file.added > 0 || file.removed > 0) && (
                      <span className="shrink-0 font-mono text-[10.5px]">
                        {file.added > 0 && <span className="text-ok">+{file.added}</span>}
                        {file.added > 0 && file.removed > 0 && ' '}
                        {file.removed > 0 && <span className="text-err">−{file.removed}</span>}
                      </span>
                    )}
                  </>
                );

                if (impl.stageId && onViewDiff) {
                  return (
                    <button
                      key={file.path}
                      type="button"
                      onClick={() => onViewDiff(impl.stageId!, file.path)}
                      className="flex w-full items-center gap-1.5 rounded-[5px] px-1 py-0.5 text-left hover:bg-panel2"
                    >
                      {content}
                    </button>
                  );
                }

                return (
                  <div key={file.path} className="flex items-center gap-1.5 px-1 py-0.5">
                    {content}
                  </div>
                );
              })}
            </div>
          )}

          {impl.attempts.length > 0 && (
            <div className="space-y-1 border-t border-line/60 pt-1.5">
              <div className="text-[10px] uppercase tracking-[0.06em] text-dim">Execution attempts</div>
              {impl.attempts.map((attempt) => <Attempt key={attempt.n} attempt={attempt} />)}
            </div>
          )}
          {impl.beforeResume.length > 0 && (
            <section aria-label="Before this resume" className="space-y-1 border-t border-line/60 pt-1.5">
              <h3 className="text-[10px] uppercase tracking-[0.06em] text-dim">Before this resume</h3>
              {impl.beforeResume.map((attempt) => <Attempt key={attempt.n} attempt={attempt} />)}
            </section>
          )}
          {impl.nextAction && <code className="block break-all text-[11px] text-text">{impl.nextAction}</code>}
        </div>
      )}
    </div>
  );
}

export function Timeline({ nodes, onViewDiff, onJumpToApproval }: TimelineProps) {
  const [promptOverrides, setPromptOverrides] = useState<Record<string, boolean>>({});
  const [coordOverrides, setCoordOverrides] = useState<Record<string, boolean>>({});
  const [implOverrides, setImplOverrides] = useState<Record<string, boolean>>({});

  const isPromptOpen = (node: PromptTreeNode): boolean =>
    promptOverrides[node.id] ?? node.isLatest;

  const isCoordOpen = (nodeId: string): boolean =>
    coordOverrides[nodeId] ?? false;

  const isImplOpen = (impl: ImplementerBranch): boolean =>
    implOverrides[impl.id] ?? defaultImplExpanded(impl);

  const allPromptsOpen = nodes.length > 0 && nodes.every((node) => isPromptOpen(node));

  const toggleAll = (): void => {
    const nextOpen = !allPromptsOpen;
    const nextPrompts: Record<string, boolean> = {};
    const nextCoords: Record<string, boolean> = {};
    const nextImpls: Record<string, boolean> = {};
    for (const node of nodes) {
      nextPrompts[node.id] = nextOpen;
      nextCoords[node.id] = nextOpen;
      for (const impl of node.implementers) {
        nextImpls[impl.id] = nextOpen;
      }
    }
    setPromptOverrides(nextPrompts);
    setCoordOverrides(nextCoords);
    setImplOverrides(nextImpls);
  };

  return (
    <section className="px-3 py-3 text-[12.5px]">
      <div className="mb-2 flex items-center justify-between gap-2 px-1">
        <span className="text-[11px] uppercase tracking-[0.06em] text-dim">
          Activity tree · {nodes.length} {nodes.length === 1 ? 'prompt' : 'prompts'}
        </span>
        {nodes.length > 0 && (
          <button
            type="button"
            onClick={toggleAll}
            className="text-[11px] font-medium text-accent hover:underline"
          >
            {allPromptsOpen ? 'Collapse all' : 'Expand all'}
          </button>
        )}
      </div>

      <div className="space-y-2.5">
        {nodes.map((node) => {
          const open = isPromptOpen(node);
          const coordOpen = isCoordOpen(node.id);
          const { collapsedSummary } = node;

          return (
            <div
              key={node.id}
              data-testid="prompt-tree-node"
              data-expanded={open ? 'true' : 'false'}
              className={`rounded-[10px] border bg-panel2/40 ${
                node.pendingPermission
                  ? 'border-warn/50'
                  : node.isLatest
                    ? 'border-line2'
                    : 'border-line'
              }`}
            >
              <button
                type="button"
                aria-expanded={open}
                onClick={() =>
                  setPromptOverrides((prev) => ({ ...prev, [node.id]: !open }))
                }
                className="flex w-full items-start gap-2 px-2.5 py-2 text-left hover:bg-panel2/60"
              >
                <span className="mt-1 shrink-0 text-[10px] text-dim">{open ? '▾' : '▸'}</span>
                <span
                  aria-hidden="true"
                  className="mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-[5px] bg-user/20 text-[10px] font-bold text-text"
                >
                  U
                </span>
                <span
                  className={`min-w-0 flex-1 font-medium text-text ${
                    open ? 'line-clamp-3' : 'truncate'
                  }`}
                  title={node.promptText}
                >
                  {node.promptText}
                </span>
                {node.stopped && <span className="shrink-0 text-[10.5px] text-warn">Stopped by you</span>}
                {node.timeLabel && (
                  <span className="mt-0.5 shrink-0 font-mono text-[10.5px] text-dim">
                    {node.timeLabel}
                  </span>
                )}
              </button>

              {!open ? (
                <div className="flex flex-wrap items-center gap-1.5 border-t border-line/60 px-3 py-1.5 text-[11.5px] text-muted">
                  <StatusGlyph status={collapsedSummary.status} />
                  <span className="font-medium text-text">{collapsedSummary.coordinatorLabel}</span>
                  {node.coordinator.status === 'err' && (
                    <span className="text-err">{node.coordinator.summary}</span>
                  )}
                  {collapsedSummary.implementerLabels.length > 0 ? (
                    <>
                      <span className="text-dim">→</span>
                      <span className="font-medium text-text">
                        {collapsedSummary.implementerLabels.join(', ')}
                      </span>
                    </>
                  ) : collapsedSummary.directEditOnly ? (
                    <span className="text-muted">· direct fix</span>
                  ) : null}
                  {collapsedSummary.fileCount > 0 && (
                    <span className="text-dim">
                      · {collapsedSummary.fileCount} {collapsedSummary.fileCount === 1 ? 'file' : 'files'}
                    </span>
                  )}
                  {collapsedSummary.approvalCount > 0 && (
                    <span className="text-dim">
                      · {collapsedSummary.approvalCount}{' '}
                      {collapsedSummary.approvalCount === 1 ? 'approval' : 'approvals'}
                    </span>
                  )}
                  {collapsedSummary.primaryStageId && onViewDiff && (
                    <button
                      type="button"
                      onClick={() =>
                        onViewDiff(
                          collapsedSummary.primaryStageId!,
                          collapsedSummary.primaryStageTitle ?? node.promptText,
                        )
                      }
                      className="ml-auto shrink-0 rounded-[5px] border border-line2 bg-panel2 px-1.5 py-0.5 text-[10.5px] text-text hover:border-accent"
                    >
                      Diff
                    </button>
                  )}
                </div>
              ) : (
                <div className="mb-2.5 ml-4 space-y-2 border-l border-line2 pr-2.5 pl-3">
                  {/* Coordinator branch */}
                  <div
                    data-testid="coordinator-branch"
                    className="overflow-hidden rounded-[8px] border border-line bg-win/60"
                  >
                    <button
                      type="button"
                      aria-expanded={coordOpen}
                      onClick={() =>
                        setCoordOverrides((prev) => ({ ...prev, [node.id]: !coordOpen }))
                      }
                      className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left hover:bg-panel2/50"
                    >
                      <span className="shrink-0 text-[10px] text-dim">{coordOpen ? '▾' : '▸'}</span>
                      <span
                        className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-semibold ${
                          BACKEND_PILL[node.coordinator.backend] ?? 'bg-panel2 text-text'
                        }`}
                      >
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${
                            BACKEND_DOT[node.coordinator.backend] ?? 'bg-dim'
                          }`}
                          aria-hidden="true"
                        />
                        <span>{node.coordinator.backendLabel}</span>
                      </span>
                      <span className={`min-w-0 flex-1 truncate text-[11.5px] ${
                        node.coordinator.status === 'err' ? 'text-err' : 'text-muted'
                      }`}>
                        {node.coordinator.summary}
                      </span>
                    </button>

                    <UsageLine usage={node.coordinatorUsage} testId="coordinator-usage" />

                    {coordOpen && (
                      <div className="border-t border-line/60 px-2.5 py-1.5">
                        {node.coordinator.actions.length === 0 ? (
                          <div className="text-[11px] text-dim">No tool actions recorded.</div>
                        ) : (
                          node.coordinator.actions.map((action) => (
                            <CoordinatorActionRow key={action.id} action={action} />
                          ))
                        )}
                      </div>
                    )}
                  </div>

                  {/* Implementer branches */}
                  {node.implementers.map((impl) => (
                    <ImplementerBranchCard
                      key={impl.id}
                      impl={impl}
                      isOpen={isImplOpen(impl)}
                      onToggle={() =>
                        setImplOverrides((prev) => ({
                          ...prev,
                          [impl.id]: !isImplOpen(impl),
                        }))
                      }
                      onViewDiff={onViewDiff}
                    />
                  ))}

                  {/* Pending approval branch */}
                  {node.pendingPermission && (
                    <div
                      data-testid="pending-permission-branch"
                      className="rounded-[8px] border border-warn/50 bg-warn/10 px-2.5 py-2 text-[11.5px]"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 font-semibold text-warn">
                          <span aria-hidden="true">⏸</span>
                          <span>Waiting for approval: {node.pendingPermission.title}</span>
                        </span>
                        {onJumpToApproval && (
                          <button
                            type="button"
                            onClick={() => onJumpToApproval(node.pendingPermission?.requestId ?? null)}
                            className="shrink-0 rounded-[5px] bg-warn px-2 py-0.5 text-[10.5px] font-semibold text-win"
                          >
                            Jump →
                          </button>
                        )}
                      </div>
                      {node.pendingPermission.detail && (
                        <div className="mt-1 truncate font-mono text-[10.5px] text-muted">
                          {node.pendingPermission.detail}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
