import type { WorktreeResultEvent } from '../../shared/protocol.js';
import { effectiveImplementerLimit, implementerRouteKey } from '../../shared/implementerRoutes.js';
import {
  stageIsApplied,
  type Activity,
  type ActivityFileChange,
  type Backend,
  type Effort,
  type FileChange,
  type LoggedEvent,
  type CostBasis,
  type RoundStatus,
  type RoundView,
  type SessionMeta,
  type StageView,
  type WorktreeStatus,
} from '../../shared/types.js';
import {
  buildTimeline,
  isAllowOptionKind,
  latestStageCalls,
  resolveStageId,
  selectedPermissionOption,
  type ChatItem,
  type PermissionItem,
  type StageCallMeta,
  type ToolCallView,
} from '../chat/timeline.js';
import { presentStage, unexpectedRoundModels } from '../chat/stagePresentation.js';
import { formatAccountRoute, formatBackendName, formatUsd } from '../format.js';
import {
  durationBetween,
  emptyUsage,
  parseTokenTotal,
  sumRoundTokens,
  sumUsage,
  summarizeCoordinatorTurns,
  type UsageSummary,
} from './usage.js';
import { countTasks, summarizeAppliedFiles } from './sessionTotals.js';

export { formatBackendName, formatUsd } from '../format.js';

export type PanelStatusKind = 'approval' | 'attention' | 'working' | 'ready' | 'empty';

export interface PanelStatus {
  kind: PanelStatusKind;
  dotClass: string;
  title: string;
  subtitle: string | null;
  detail: string | null;
  warnings: string[];
  pendingPermissionId: string | null;
  canReconnect: boolean;
  mergeReminder: string | null;
}

export type TreeBranchStatus = 'ok' | 'running' | 'paused' | 'warn' | 'err' | 'neutral';

export interface CoordinatorActionItem {
  id: string;
  kind: 'read' | 'edit' | 'command' | 'subagent' | 'approval' | 'other';
  label: string;
  detail: string | null;
  status: TreeBranchStatus;
  stopped?: boolean;
  model?: string | null;
  effort?: string | null;
}

export interface CoordinatorBranch {
  backend: Backend;
  backendLabel: string;
  summary: string;
  status: TreeBranchStatus;
  actions: CoordinatorActionItem[];
  directFileCount: number;
}

export interface AttemptRow {
  n: number;
  backend: Backend;
  backendLabel: string;
  subscriptionId?: string;
  accountName?: string;
  model: string;
  effortText: string;
  status: RoundStatus;
  overLimit: boolean;
  costUsd: number | null;
  tokens: string | null;
  tokenTotal: number | null;
  durationMs: number | null;
  fallbacks: string[];
  notes?: string[];
  providerStatus?: string | null;
  costBasis?: CostBasis | null;
  costLowerBound?: boolean;
  actualModels: string | null;
}

export interface ImplementerBranch {
  id: string;
  stageId: string | null;
  toolCallId: string | null;
  title: string;
  backend: Backend | null;
  backendLabel: string;
  subscriptionId?: string;
  accountName?: string;
  status: TreeBranchStatus;
  statusLabel: string;
  hasOverLimit: boolean;
  notices: string[];
  files: FileChange[];
  attempts: AttemptRow[];
  beforeResume: AttemptRow[];
  toolStopped: boolean;
  nextAction: string | null;
  canViewDiff: boolean;
  usage: UsageSummary;
}

export interface PendingPermissionBranch {
  requestId: string;
  title: string;
  detail: string | null;
  toolKind: string;
}

export interface PromptCollapsedSummary {
  coordinatorLabel: string;
  implementerLabels: string[];
  directEditOnly: boolean;
  fileCount: number;
  primaryStageId: string | null;
  primaryStageTitle: string | null;
  approvalCount: number;
  status: TreeBranchStatus;
}

export interface PromptTreeNode {
  id: string;
  index: number;
  promptText: string;
  at: string;
  timeLabel: string;
  isLatest: boolean;
  status: TreeBranchStatus;
  stopped: boolean;
  coordinator: CoordinatorBranch;
  coordinatorUsage: UsageSummary;
  implementers: ImplementerBranch[];
  pendingPermission: PendingPermissionBranch | null;
  collapsedSummary: PromptCollapsedSummary;
}

export interface PanelDerivationInput {
  session?: SessionMeta;
  events: LoggedEvent[];
  items?: ChatItem[];
  activity?: Activity;
  stagesById?: Record<string, StageView>;
  stageIdByToolCall?: Record<string, string>;
  worktreeResult?: WorktreeResultEvent;
  worktreeStatus?: WorktreeStatus | null;
}

const EFFORT_RANK: Record<Effort, number> = {
  low: 0,
  medium: 1,
  high: 2,
  xhigh: 3,
  max: 4,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function formatDuration(ms: number): string {
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 1) {
    return '<1s';
  }
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) {
    return `${minutes}m ${totalSeconds % 60}s`;
  }
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function formatTokenTotal(tokens: number): string {
  return `${tokens.toLocaleString('en-US')} ${tokens === 1 ? 'token' : 'tokens'}`;
}

export function formatUsageLine(usage: UsageSummary): string | null {
  const parts: string[] = [];
  if (usage.durationMs !== null) {
    parts.push(formatDuration(usage.durationMs));
  }
  if (usage.tokens !== null) {
    parts.push(formatTokenTotal(usage.tokens));
  }
  if (usage.costUsd !== null) {
    parts.push(formatUsd(usage.costUsd));
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function formatTimeHHMM(at: string): string {
  if (!at) {
    return '';
  }
  const ms = Date.parse(at);
  if (!Number.isFinite(ms)) {
    return '';
  }
  const date = new Date(ms);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function formatElapsedLabel(session?: SessionMeta, hasPrompts?: boolean): string {
  if (!session) {
    return 'New';
  }
  if (hasPrompts === false && session.status === 'idle') {
    return 'New';
  }
  const start = Date.parse(session.createdAt);
  if (!Number.isFinite(start)) {
    return 'New';
  }
  const mins = Math.max(0, Math.floor((Date.now() - start) / 60_000));
  const duration =
    mins < 1
      ? '<1m'
      : mins < 60
        ? `${mins}m`
        : mins % 60 > 0
          ? `${Math.floor(mins / 60)}h ${mins % 60}m`
          : `${Math.floor(mins / 60)}h`;

  if (session.status === 'starting' || session.status === 'running' || session.status === 'waiting') {
    return `Active · ${duration}`;
  }
  if (session.status === 'disconnected') {
    return `Disconnected · ${duration}`;
  }
  if (session.status === 'error') {
    return `Error · ${duration}`;
  }
  return `Idle · ${duration}`;
}

export function mergeSessionStages(
  activity?: Activity,
  stagesById: Record<string, StageView> = {},
  referencedIds?: Iterable<string>,
): StageView[] {
  const base = activity?.stages ?? [];
  const result: StageView[] = [];
  const seen = new Set<string>();
  for (const stage of base) {
    const merged = stagesById[stage.id] ?? stage;
    seen.add(merged.id);
    result.push(merged);
  }
  if (referencedIds) {
    for (const id of referencedIds) {
      if (!seen.has(id) && stagesById[id]) {
        seen.add(id);
        result.push(stagesById[id]!);
      }
    }
  }
  return result;
}

function collectReferencedStageIds(
  items: ChatItem[],
  stageIdByToolCall: Record<string, string> = {},
): string[] {
  const ids: string[] = [];
  for (const item of items) {
    if (item.kind === 'stage') {
      const resolved = resolveStageId(item.stageId, stageIdByToolCall[item.toolCallId]);
      if (resolved) {
        ids.push(resolved);
      }
    } else if (item.kind === 'subagent') {
      ids.push(...collectReferencedStageIds(item.items, stageIdByToolCall));
    }
  }
  return ids;
}

function formatEffortForRound(round: RoundView): string {
  const { requested, applied, limit, clamped } = round.effort;
  if (clamped && applied) {
    return limit ? `${requested} → ${applied} (limit ${limit})` : `${requested} → ${applied}`;
  }
  if (applied && requested && applied !== requested) {
    return `${requested} → ${applied}`;
  }
  return applied ?? requested ?? '';
}

function isRoundOverLimit(round: RoundView, limit: Effort | null): boolean {
  if (round.overLimit) {
    return true;
  }
  if (!limit || !round.effort.applied) {
    return false;
  }
  return EFFORT_RANK[round.effort.applied] > EFFORT_RANK[limit];
}

function cleanFallbackMessage(raw: string): string {
  return raw.replace(/^fallback:\s*/i, '').trim();
}

function extractFilePathFromInput(input: unknown): string | null {
  if (!isRecord(input)) {
    return null;
  }
  for (const key of ['file_path', 'path', 'TargetFile', 'AbsolutePath', 'filePath']) {
    const candidate = input[key];
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return null;
}

function truncateText(text: string, maxLen = 72): string {
  const compact = text.trim().replace(/\s+/g, ' ');
  if (compact.length <= maxLen) {
    return compact;
  }
  return `${compact.slice(0, maxLen - 1)}…`;
}

export function isWorktreeMergedOrRemoved(
  events: LoggedEvent[],
  worktreeResult?: WorktreeResultEvent,
): boolean {
  if (worktreeResult?.ok && (worktreeResult.commit || worktreeResult.action === 'remove')) {
    return true;
  }
  for (const event of events) {
    if (event.dir !== 'app' || !isRecord(event.payload)) {
      continue;
    }
    if (event.kind === 'merge' && typeof event.payload.commit === 'string' && event.payload.commit) {
      return true;
    }
    if (event.kind === 'worktree.removed') {
      return true;
    }
  }
  return false;
}

function findLastPendingPermission(items: ChatItem[]): PermissionItem | null {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]!;
    if (item.kind === 'permission' && item.state === 'pending') {
      return item;
    }
    if (item.kind === 'subagent') {
      const nested = findLastPendingPermission(item.items);
      if (nested) {
        return nested;
      }
    }
  }
  return null;
}

function findActiveToolCall(items: ChatItem[]): { call: ToolCallView; actorLabel: string } | null {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]!;
    if (item.kind === 'tool' && (item.call.status === 'pending' || item.call.status === 'in_progress')) {
      return { call: item.call, actorLabel: 'Coordinator' };
    }
    if (item.kind === 'subagent') {
      const nested = findActiveToolCall(item.items);
      if (nested) {
        return { call: nested.call, actorLabel: item.title };
      }
    }
  }
  return null;
}

function readySubtitle(
  stages: StageView[],
  activity: Activity | undefined,
  fileCount: number,
  calls: ReadonlyMap<string, StageCallMeta>,
): string {
  const tasks = countTasks(stages, activity?.plan ?? null, calls);
  if (tasks.total > 0) {
    return `${tasks.done} / ${tasks.total} ${tasks.total === 1 ? 'task' : 'tasks'} done`;
  }
  const firstStage = stages[0];
  if (firstStage) {
    const applied = stages.filter((stage) => presentStage(stage, stage.id, calls.get(stage.id)).status === 'applied').length;
    if (stages.length === 1 && applied === 1) return `Completed ${firstStage.title}`;
    return `${applied} / ${stages.length} ${stages.length === 1 ? 'stage' : 'stages'} applied`;
  }
  return fileCount > 0 ? `Updated ${fileCount} ${fileCount === 1 ? 'file' : 'files'}` : 'Waiting for your reply';
}

function collectWarnings(
  activity: Activity | undefined,
  stages: StageView[],
  session: SessionMeta | undefined,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const w of activity?.warnings ?? []) {
    if (w && !seen.has(w)) {
      seen.add(w);
      result.push(w);
    }
  }
  for (const stage of stages) {
    for (const round of stage.rounds) {
      const limit = effectiveImplementerLimit(round, round.effort.limit, session?.team);
      if (isRoundOverLimit(round, limit)) {
        const applied = round.effort.applied ?? round.effort.requested;
        const candidate = `Stage "${stage.title}" round ${round.n} (${implementerRouteKey(round)}) ran at ${applied}, above limit ${limit ?? 'allowed'}`;
        if (!seen.has(candidate)) {
          seen.add(candidate);
          result.push(candidate);
        }
      }
    }
  }
  return result;
}

export function derivePanelStatus(input: PanelDerivationInput): PanelStatus {
  const { session, events, activity, stagesById, stageIdByToolCall, worktreeResult, worktreeStatus } = input;
  const items = input.items ?? buildTimeline(events);
  const calls = latestStageCalls(items, stageIdByToolCall);
  const stages = mergeSessionStages(
    activity,
    stagesById,
    Object.keys(stagesById ?? {}),
  );
  const warnings = collectWarnings(activity, stages, session);
  const coordBackend = session?.team.coordinator.backend ?? 'claude';
  const coordName = formatBackendName(coordBackend);
  const userPrompts = items.filter((item): item is Extract<ChatItem, { kind: 'user' }> => item.kind === 'user');
  const latestPrompt = userPrompts.at(-1);
  const isInactive =
    !session || session.status === 'idle' || session.status === 'disconnected' || session.status === 'error';

  // 1. Waiting for user approval
  const pendingPerm = !isInactive ? findLastPendingPermission(items) : null;
  if (session && !isInactive && (pendingPerm !== null || session.status === 'waiting')) {
    return {
      kind: 'approval',
      dotClass: 'bg-warn',
      title: 'Waiting for your approval',
      subtitle: pendingPerm?.title ?? 'Approval needed to continue',
      detail: pendingPerm?.detail ?? null,
      warnings,
      pendingPermissionId: pendingPerm?.requestId || null,
      canReconnect: false,
      mergeReminder: null,
    };
  }

  const runningStage = [...stages].reverse().find((stage) =>
    presentStage(stage, stage.id, calls.get(stage.id)).status === 'running',
  );
  if (session && runningStage) {
    const activeRound = [...runningStage.rounds].reverse().find((round) => round.status === 'running');
    const runnerLabel = activeRound?.backend
      ? `${formatAccountRoute(activeRound.backend, activeRound.subscriptionId, activeRound.accountName)} (Coder)`
      : 'impl stage';
    return {
      kind: 'working',
      dotClass: 'bg-accent',
      title: 'Working',
      subtitle: runningStage.title,
      detail: `${runnerLabel} running`,
      warnings,
      pendingPermissionId: null,
      canReconnect: false,
      mergeReminder: null,
    };
  }

  const stageNeedingAttention = [...stages].reverse().find((stage) =>
    stage.status === 'kept' || stage.status === 'interrupted' || stage.workspaceKept,
  );
  if (session && !['disconnected', 'error'].includes(session.status) && stageNeedingAttention) {
    const presentation = presentStage(stageNeedingAttention, stageNeedingAttention.id);
    return {
      kind: 'attention',
      dotClass: 'bg-warn',
      title: 'Attention needed',
      subtitle: `${presentation.statusLabel} · ${presentation.title}`,
      detail: presentation.nextAction,
      warnings,
      pendingPermissionId: null,
      canReconnect: false,
      mergeReminder: null,
    };
  }

  if (session?.status === 'idle' && latestPrompt?.failure) {
    return {
      kind: 'attention',
      dotClass: 'bg-err',
      title: 'Last prompt failed',
      subtitle: latestPrompt.failure.split('\n')[0] ?? null,
      detail: null,
      warnings,
      pendingPermissionId: null,
      canReconnect: false,
      mergeReminder: null,
    };
  }

  // 2. Attention needed (disconnected, error, or over-limit/activity warnings)
  if (session && (session.status === 'disconnected' || session.status === 'error' || warnings.length > 0)) {
    const canReconnect = session.status === 'disconnected' || session.status === 'error';
    const lastErrorNotice = [...items]
      .reverse()
      .find((item): item is Extract<ChatItem, { kind: 'notice' }> => item.kind === 'notice' && item.tone === 'error');
    const subtitle =
      session.status === 'disconnected'
        ? (lastErrorNotice?.text.split('\n')[0] ?? 'Agent disconnected')
        : session.status === 'error'
          ? (lastErrorNotice?.text.split('\n')[0] ?? 'Session encountered an error')
          : (warnings[0] ?? 'Review warnings below');

    return {
      kind: 'attention',
      dotClass: 'bg-err',
      title: 'Attention needed',
      subtitle,
      detail:
        warnings.length > 0 && canReconnect
          ? warnings[0] ?? null
          : session.status === 'disconnected'
            ? 'Reconnect the session to continue'
            : null,
      warnings,
      pendingPermissionId: null,
      canReconnect,
      mergeReminder: null,
    };
  }

  // 3. Working
  if (session && (session.status === 'starting' || session.status === 'running')) {
    const activeTool = findActiveToolCall(items);
    if (activeTool) {
      return {
        kind: 'working',
        dotClass: 'bg-accent',
        title: 'Working',
        subtitle: activeTool.call.title,
        detail: `${coordName} (${activeTool.actorLabel})`,
        warnings: [],
        pendingPermissionId: null,
        canReconnect: false,
        mergeReminder: null,
      };
    }

    return {
      kind: 'working',
      dotClass: 'bg-accent',
      title: 'Working',
      subtitle:
        session.status === 'starting'
          ? 'Starting coordinator…'
          : latestPrompt
            ? truncateText(latestPrompt.text)
            : 'Coordinator working…',
      detail: `${coordName} (Coordinator)`,
      warnings: [],
      pendingPermissionId: null,
      canReconnect: false,
      mergeReminder: null,
    };
  }

  // 4. Empty / brand-new session
  if (!session || (userPrompts.length === 0 && stages.length === 0 && !activity?.plan?.tasks.length)) {
    return {
      kind: 'empty',
      dotClass: 'bg-dim',
      title: 'Ready to start',
      subtitle: 'Describe a task to begin',
      detail: null,
      warnings: [],
      pendingPermissionId: null,
      canReconnect: false,
      mergeReminder: null,
    };
  }

  // 5. Ready for next prompt
  const { fileCount } = summarizeAppliedFiles(activity?.files ?? []);
  let mergeReminder: string | null = null;
  if (session.checkout.kind === 'worktree' && worktreeStatus?.isWorktree && worktreeStatus.exists &&
      !isWorktreeMergedOrRemoved(events, worktreeResult)) {
    const count = worktreeStatus.checkoutUnmergedCommits;
    if (worktreeStatus.dirty) mergeReminder = 'Commit worktree changes before merging';
    else if (count === 0) mergeReminder = 'Nothing to merge';
    else if (count) mergeReminder = `${count} ${count === 1 ? 'commit' : 'commits'} to review`;
  }

  const subtitle = readySubtitle(stages, activity, fileCount, calls);

  return {
    kind: 'ready',
    dotClass: 'bg-ok',
    title: 'Ready for next prompt',
    subtitle,
    detail: null,
    warnings: [],
    pendingPermissionId: null,
    canReconnect: false,
    mergeReminder,
  };
}

function buildImplementerBranch(
  key: string,
  stage: StageView | undefined,
  stageId: string | null,
  toolCallId: string | null,
  callMeta: StageCallMeta | undefined,
  session: SessionMeta | undefined,
): ImplementerBranch {
  const presentation = presentStage(stage, stageId, callMeta);
  const latestRound = presentation.rounds.at(-1);
  const toAttempt = (round: RoundView): AttemptRow => ({
    n: round.n,
    backend: round.backend,
    backendLabel: formatAccountRoute(round.backend, round.subscriptionId, round.accountName),
    ...(round.subscriptionId ? { subscriptionId: round.subscriptionId, accountName: round.accountName } : {}),
    model: round.model,
    effortText: formatEffortForRound(round),
    status: round.status,
    overLimit: isRoundOverLimit(round, effectiveImplementerLimit(round, round.effort.limit, session?.team)),
    costUsd: round.costUsd,
    tokens: round.tokens,
    tokenTotal: parseTokenTotal(round.tokens),
    durationMs: durationBetween(round.startedAt, round.endedAt),
    fallbacks: round.fallbacks.map(cleanFallbackMessage).filter(Boolean),
    notes: round.notes,
    providerStatus: round.providerStatus,
    costBasis: round.costBasis,
    costLowerBound: round.costLowerBound,
    actualModels: round === latestRound && presentation.status === 'foreign' ? null : unexpectedRoundModels(round),
  });
  const attempts = presentation.rounds.map(toAttempt);
  const beforeResume = presentation.beforeResume.map(toAttempt);
  const hasOverLimit = attempts.some((attempt) => attempt.overLimit);
  const primaryRound = [...attempts].reverse().find((round) => round.status !== 'quota') ?? attempts.at(-1);
  const notices = new Set([...presentation.skipped, ...presentation.fallbackNotices]);
  for (const { fallbacks } of attempts) {
    for (const fallback of fallbacks) notices.add(fallback);
  }
  if (hasOverLimit) notices.add('Ran above configured effort limit');
  if (presentation.notice) notices.add(presentation.notice);
  const status: Record<ReturnType<typeof presentStage>['status'], TreeBranchStatus> = {
    running: 'running',
    applied: hasOverLimit ? 'warn' : 'ok',
    unapplied: 'neutral',
    quota: 'warn',
    failed: 'err',
    foreign: 'err',
    interrupted: 'warn',
    'not ready': 'err',
    kept: 'warn',
    discarded: 'neutral',
    stopped: 'neutral',
    awaiting: 'neutral',
  };

  return {
    id: key,
    stageId: stageId === 'none' ? null : stageId,
    toolCallId,
    title: presentation.title,
    backend: primaryRound?.backend ?? null,
    backendLabel: primaryRound ? `${primaryRound.backendLabel} · Coder` : 'Coder',
    ...(primaryRound?.subscriptionId ? { subscriptionId: primaryRound.subscriptionId, accountName: primaryRound.accountName } : {}),
    status: status[presentation.status],
    statusLabel: presentation.statusLabel,
    hasOverLimit,
    notices: [...notices],
    files: presentation.files,
    attempts,
    beforeResume,
    toolStopped: presentation.toolStopped,
    nextAction: presentation.nextAction,
    canViewDiff: presentation.canViewDiff,
    usage: {
      ...sumUsage(attempts.map((attempt) => ({
        durationMs: attempt.durationMs,
        tokens: null,
        costUsd: attempt.costBasis || attempt.costLowerBound ? null : attempt.costUsd,
      }))),
      tokens: sumRoundTokens(presentation.rounds.map((round) => ({ stageId: key, round }))),
    },
  };
}

function permissionOutcome(
  item: PermissionItem,
  state: Exclude<PermissionItem['state'], 'pending'>,
): { label: string; allowed: boolean } {
  switch (state) {
    case 'auto':
      return { label: 'Auto-allowed', allowed: true };
    case 'expired':
      return { label: 'Expired', allowed: false };
    case 'cancelled':
      return { label: 'Denied', allowed: false };
    case 'selected': {
      const option = selectedPermissionOption(item);
      if (!option) return { label: 'Answered', allowed: false };
      return isAllowOptionKind(option.kind)
        ? { label: 'Approved', allowed: true }
        : { label: 'Denied', allowed: false };
    }
  }
}

function buildCoordinatorBranch(
  items: ChatItem[],
  implementerCount: number,
  session: SessionMeta | undefined,
  activity: Activity | undefined,
  isNodeRunning: boolean,
  promptFailure: string | null,
): { branch: CoordinatorBranch; approvalCount: number; pendingPermission: PendingPermissionBranch | null } {
  const coordBackend: Backend = session?.team.coordinator.backend ?? 'claude';
  const coordName = formatBackendName(coordBackend);
  const subagentById = new Map((activity?.subagents ?? []).map((run) => [run.id, run]));

  const actions: CoordinatorActionItem[] = [];
  let readCount = 0;
  const directFiles = new Set<string>();
  let subagentCount = 0;
  let commandCount = 0;
  let approvalCount = 0;
  let pendingPermission: PendingPermissionBranch | null = null;
  let hasActiveCoordTool = false;

  const isSessionInactive =
    !session || session.status === 'idle' || session.status === 'disconnected' || session.status === 'error';

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    if (item.kind === 'toolGroup') {
      readCount += item.calls.length;
      actions.push({
        id: `coord-group-${i}`,
        kind: 'read',
        label: item.label,
        detail: null,
        status: 'ok',
      });
    } else if (item.kind === 'tool') {
      const call = item.call;
      const toolStatus: TreeBranchStatus =
        call.status === 'stopped' ? 'neutral' : call.status === 'failed'
          ? 'err'
          : call.status === 'pending' || call.status === 'in_progress'
            ? 'running'
            : 'ok';
      if (toolStatus === 'running') {
        hasActiveCoordTool = true;
      }
      if (call.kind === 'read' || call.kind === 'search' || call.kind === 'fetch') {
        readCount += 1;
        actions.push({
          id: call.id,
          kind: 'read',
          label: call.title,
          detail: extractFilePathFromInput(call.input),
          status: toolStatus,
          stopped: call.status === 'stopped',
        });
      } else if (call.kind === 'edit') {
        const file = extractFilePathFromInput(call.input);
        if (call.status === 'completed') directFiles.add(file ?? call.id);
        actions.push({
          id: call.id,
          kind: 'edit',
          label: call.title,
          detail: file,
          status: toolStatus,
          stopped: call.status === 'stopped',
        });
      } else {
        commandCount += 1;
        actions.push({
          id: call.id,
          kind: call.kind === 'execute' ? 'command' : 'other',
          label: call.title,
          detail: null,
          status: toolStatus,
          stopped: call.status === 'stopped',
        });
      }
    } else if (item.kind === 'subagent') {
      subagentCount += 1;
      const runMeta = subagentById.get(item.id);
      const effort = runMeta?.requestedEffort && runMeta.effort && runMeta.requestedEffort !== runMeta.effort
        ? `${runMeta.requestedEffort} → ${runMeta.effort}`
        : (runMeta?.effort ?? item.effort);
      const model = runMeta?.model ?? item.model;
      const nestedActive = findActiveToolCall(item.items) !== null;
      actions.push({
        id: item.id,
        kind: 'subagent',
        label: item.title,
        detail: null,
        status: item.stopped ? 'neutral' : nestedActive ? 'running' : 'ok',
        stopped: item.stopped,
        model,
        effort,
      });
    } else if (item.kind === 'permission') {
      const effectiveState = item.state === 'pending' && isSessionInactive ? 'expired' : item.state;
      if (effectiveState === 'pending') {
        pendingPermission = {
          requestId: item.requestId,
          title: item.title,
          detail: item.detail,
          toolKind: item.toolKind,
        };
      } else {
        const outcome = permissionOutcome(item, effectiveState);
        if (outcome.allowed) {
          approvalCount += 1;
        }
        actions.push({
          id: `perm-${item.requestId}-${i}`,
          kind: 'approval',
          label: `${outcome.label}: ${item.title}`,
          detail: item.detail,
          status: outcome.allowed ? 'ok' : 'warn',
        });
      }
    }
  }

  const directFileCount = directFiles.size;
  const summaryParts: string[] = [];
  if (implementerCount > 0) {
    summaryParts.push(`Planned ${implementerCount} ${implementerCount === 1 ? 'task' : 'tasks'}`);
  } else if (directFileCount > 0) {
    summaryParts.push(`Direct edit · ${directFileCount} ${directFileCount === 1 ? 'file' : 'files'}`);
  }
  if (readCount > 0) {
    summaryParts.push(`${readCount} ${readCount === 1 ? 'read' : 'reads'}`);
  }
  if (subagentCount > 0) {
    summaryParts.push(`${subagentCount} ${subagentCount === 1 ? 'subagent' : 'subagents'}`);
  }
  if (commandCount > 0 && implementerCount === 0) {
    summaryParts.push(`${commandCount} ${commandCount === 1 ? 'command' : 'commands'}`);
  }

  if (promptFailure) {
    actions.push({ id: 'prompt-failure', kind: 'other', label: 'Prompt failed', detail: promptFailure, status: 'err' });
  }
  const summary = promptFailure
    ? 'Failed'
    : summaryParts.length > 0
      ? summaryParts.join(' · ')
      : isNodeRunning
        ? 'Working…'
        : 'Responded';

  const status: TreeBranchStatus = promptFailure ? 'err' : hasActiveCoordTool ? 'running' : 'ok';

  return {
    branch: {
      backend: coordBackend,
      backendLabel: `${coordName} · Coordinator`,
      summary,
      status,
      actions,
      directFileCount,
    },
    approvalCount,
    pendingPermission,
  };
}

export function buildPanelTree(input: PanelDerivationInput): PromptTreeNode[] {
  const { session, events, activity, stagesById = {}, stageIdByToolCall = {} } = input;
  const items = input.items ?? buildTimeline(events);
  const stages = mergeSessionStages(
    activity,
    stagesById,
    collectReferencedStageIds(items, stageIdByToolCall),
  );
  const stageMap = new Map(stages.map((stage) => [stage.id, stage]));
  const stagesInActivity = new Set(activity?.stages.map((stage) => stage.id));
  const appliedFilesByStage = new Map<string, ActivityFileChange[]>();
  for (const file of activity?.files ?? []) {
    if (!file.applied || !file.stageId) continue;
    const files = appliedFilesByStage.get(file.stageId);
    if (files) files.push(file);
    else appliedFilesByStage.set(file.stageId, [file]);
  }

  interface Segment {
    promptText: string;
    promptFailure: string | null;
    at: string;
    items: ChatItem[];
  }

  const segments: Segment[] = [];
  let current: Segment | null = null;

  for (const item of items) {
    if (item.kind === 'user') {
      current = { promptText: item.text, promptFailure: item.failure ?? null, at: item.at, items: [] };
      segments.push(current);
    } else if (current) {
      current.items.push(item);
    }
  }

  if (segments.length === 0) {
    if (stages.length === 0) {
      return [];
    }
    segments.push({
      promptText: stages[0]?.title ?? 'Session task',
      promptFailure: null,
      at: session?.createdAt ?? '',
      items,
    });
  }

  const referencedStageIds = new Set<string>();
  const rawNodes = segments.map((segment, index) => {
    const isLatest = index === segments.length - 1;
    const implementers: ImplementerBranch[] = [];

    for (const item of segment.items) {
      if (item.kind !== 'stage') {
        continue;
      }
      const resolvedId =
        item.stageId === 'none'
          ? 'none'
          : (item.stageId ?? stageIdByToolCall[item.toolCallId] ?? null);
      const stage = resolvedId && resolvedId !== 'none' ? stageMap.get(resolvedId) : undefined;
      if (resolvedId && resolvedId !== 'none') {
        referencedStageIds.add(resolvedId);
      }
      implementers.push(
        buildImplementerBranch(
          item.toolCallId,
          stage,
          resolvedId,
          item.toolCallId,
          item.callMeta,
          session,
        ),
      );
    }

    return { segment, index, isLatest, implementers };
  });

  // Attach any unreferenced stages (e.g. loaded from activity before stage call events arrive) to the last node.
  const lastRaw = rawNodes[rawNodes.length - 1];
  if (lastRaw) {
    for (const stage of stages) {
      if (!referencedStageIds.has(stage.id)) {
        lastRaw.implementers.push(
          buildImplementerBranch(stage.id, stage, stage.id, null, undefined, session),
        );
      }
    }
  }

  const isSessionLive =
    Boolean(session) &&
    (session?.status === 'starting' || session?.status === 'running' || session?.status === 'waiting');

  const coordinatorUsages = summarizeCoordinatorTurns(
    activity?.coordinatorTurns ?? [],
    rawNodes.map(({ segment }) => segment.at),
  );

  return rawNodes.map(({ segment, index, isLatest, implementers }) => {
    const stopped = segment.items.some((item) => item.kind === 'stopped');
    const nodeRunning = isLatest && isSessionLive && !stopped && !segment.promptFailure;
    const { branch: coordinator, approvalCount, pendingPermission } = buildCoordinatorBranch(
      segment.items,
      implementers.length,
      session,
      activity,
      nodeRunning,
      segment.promptFailure,
    );

    const appliedPaths = new Set<string>();
    for (const impl of implementers) {
      if (!impl.stageId) continue;
      const files = appliedFilesByStage.get(impl.stageId);
      if (files) {
        for (const file of files) {
          if (file.round === null ? impl.files.length > 0 : impl.attempts.some((round) => round.n === file.round)) {
            appliedPaths.add(file.path);
          }
        }
      } else if (!stagesInActivity.has(impl.stageId)) {
        const stage = stageMap.get(impl.stageId);
        if (stage && stageIsApplied(stage)) {
          for (const file of impl.files) appliedPaths.add(file.path);
        }
      }
    }
    const totalFileCount = appliedPaths.size + coordinator.directFileCount;

    const uniqueImplLabels: string[] = [];
    for (const impl of implementers) {
      if (impl.backend) {
        const name = formatAccountRoute(impl.backend, impl.subscriptionId, impl.accountName);
        if (!uniqueImplLabels.includes(name)) {
          uniqueImplLabels.push(name);
        }
      }
    }

    const hasError = coordinator.status === 'err' || implementers.some((impl) => impl.status === 'err');
    const hasWarn = implementers.some((impl) => impl.status === 'warn' || impl.hasOverLimit);
    const hasRunning = implementers.some((impl) => impl.status === 'running') || coordinator.status === 'running';
    const isNeutral = stopped || (implementers.length > 0 && implementers.every((impl) => impl.status === 'neutral'));

    const nodeStatus: TreeBranchStatus = pendingPermission
      ? 'paused'
      : hasError
        ? 'err'
        : hasRunning || nodeRunning
          ? 'running'
          : hasWarn
            ? 'warn'
            : isNeutral ? 'neutral' : 'ok';

    const primaryStage = implementers.find((impl) => impl.canViewDiff) ?? null;

    return {
      id: `prompt-${index}`,
      index,
      promptText: segment.promptText,
      at: segment.at,
      timeLabel: formatTimeHHMM(segment.at),
      isLatest,
      status: nodeStatus,
      stopped,
      coordinator,
      coordinatorUsage: coordinatorUsages[index] ?? emptyUsage(),
      implementers,
      pendingPermission,
      collapsedSummary: {
        coordinatorLabel: formatBackendName(coordinator.backend),
        implementerLabels: uniqueImplLabels,
        directEditOnly: implementers.length === 0 && coordinator.directFileCount > 0,
        fileCount: totalFileCount,
        primaryStageId: primaryStage?.stageId ?? null,
        primaryStageTitle: primaryStage?.title ?? null,
        approvalCount,
        status: nodeStatus,
      },
    };
  });
}
