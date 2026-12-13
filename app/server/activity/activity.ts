import type {
  Activity,
  ActivityFileChange,
  ActorId,
  ActorSummary,
  Backend,
  CoordinatorTurn,
  CostLine,
  Effort,
  FileNotAppliedReason,
  LoggedEvent,
  PlanView,
  RoundView,
  StageView,
  SubagentRun,
  Team,
  TimelineEntry,
} from '../../shared/types.js';
import { COST_BASIS_LABEL } from '../../shared/costBasis.js';
import { effectiveImplementerLimit, implementerRouteKey } from '../../shared/implementerRoutes.js';
import { stageIsApplied } from '../../shared/types.js';
import {
  extractCommandString,
  extractStageIdsFromOutput,
  extractUpdateOutputText,
  StageTerminalOutputs,
  refreshesStage,
  stageCommands,
  stageLinkFromPayload,
  type StageLink,
} from '../impl/stageCommands.js';
import { summarizeImplementerCosts, type CostObservation } from './implementerCosts.js';

export type { Activity, ActivityFileChange, ActorId, ActorSummary, CostLine, SubagentRun, TimelineEntry };

const EFFORT_RANK: Record<Effort, number> = {
  low: 0,
  medium: 1,
  high: 2,
  xhigh: 3,
  max: 4,
};

// Collapse whitespace runs in timeline titles.
const WHITESPACE_RE = /\s+/g;

interface PermissionOptionMeta {
  optionId: string;
  name: string;
  kind: string;
}

interface TrackedToolCall {
  id: string;
  kind: string;
  status: string;
  changedAt: string;
  changedSeq: number;
  ownerSubagentId: string | null;
  locations: Set<string>;
  diffStats: Map<string, { added: number; removed: number; status: 'added' | 'modified' | 'deleted' }>;
}

interface TrackedSubagent {
  id: string;
  type: string;
  description: string | null;
  model: string | null;
  effort: string | null;
  requestedEffort: string | null;
  startedAt: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEffort(value: unknown): value is Effort {
  return typeof value === 'string' && value in EFFORT_RANK;
}

function getClaudeCodeMeta(update: Record<string, unknown>): Record<string, unknown> | null {
  if (!isRecord(update._meta)) {
    return null;
  }
  return isRecord(update._meta.claudeCode) ? update._meta.claudeCode : null;
}

function isAgentToolUpdate(update: Record<string, unknown>): boolean {
  const claudeCode = getClaudeCodeMeta(update);
  if (claudeCode?.toolName === 'Agent') {
    return true;
  }
  return update.name === 'Agent';
}

function extractTextFromBlocks(blocks: unknown): string {
  if (!Array.isArray(blocks)) return '';
  return blocks.flatMap((block) => isRecord(block) && block.type === 'text' && typeof block.text === 'string' && block.text
    ? [block.text]
    : []).join('\n');
}

export interface StageReference extends StageLink {
  fromOutput: boolean;
  startedAt: string;
}

export function extractStageReferences(events: LoggedEvent[]): StageReference[] {
  const projection = createStageReferenceProjection();
  for (const event of events) projection.observe(event);
  return projection.snapshot();
}

export function createStageReferenceProjection() {
  const projected = new Map<string, StageReference>();
  const legacy = new Map<string, StageReference>();
  const runs = new Map<string, string>();
  const terminalOutputs = new StageTerminalOutputs();

  function observe(event: LoggedEvent): void {
    if (event.dir === 'app' && event.kind === 'stage.linked') {
      const link = stageLinkFromPayload(event.payload);
      if (link) {
        projected.set(link.stageId, {
          ...link,
          fromOutput: true,
          startedAt: (link.toolCallId ? runs.get(link.toolCallId) : undefined) ?? event.at,
        });
      }
    }
    if (event.dir !== 'in' || event.kind !== 'session/update' || !isRecord(event.payload)) return;
    const params = event.payload.params;
    if (!isRecord(params) || !isRecord(params.update)) return;
    const update = params.update;
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return;
    const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
    const commands = stageCommands(extractCommandString(update.rawInput));
    for (const command of commands) {
      if (command.action === 'run' && toolCallId && !runs.has(toolCallId)) runs.set(toolCallId, event.at);
      if (command.action !== 'run' && command.stageId &&
        (command.action === 'resume' || refreshesStage(command)) && !legacy.has(command.stageId)) {
        legacy.set(command.stageId, { stageId: command.stageId, toolCallId: null, fromOutput: false, startedAt: event.at });
      }
    }
    const terminal = terminalOutputs.observe(toolCallId, update, commands.length > 0);
    for (const id of extractStageIdsFromOutput([extractUpdateOutputText(update), terminal?.output].join('\n'))) {
      if (id === 'none') {
        runs.delete(toolCallId);
        for (const [stageId, link] of legacy) {
          if (toolCallId && link.toolCallId === toolCallId) legacy.delete(stageId);
        }
        continue;
      }
      const previous = legacy.get(id);
      if (previous?.toolCallId) continue;
      const startedAt = runs.get(toolCallId);
      legacy.set(id, {
        stageId: id, toolCallId: startedAt ? toolCallId : null, fromOutput: true,
        startedAt: startedAt ?? previous?.startedAt ?? event.at,
      });
    }
  }
  function snapshot(): StageReference[] {
    return [...new Map([...legacy, ...projected]).values()];
  }

  return { observe, snapshot };
}

function truncateLine(text: string, maxLen = 88): string {
  const clean = text.trim().replace(WHITESPACE_RE, ' ');
  if (clean.length <= maxLen) {
    return clean;
  }
  return `${clean.slice(0, maxLen - 1)}…`;
}

function parsePermissionOptions(raw: unknown): PermissionOptionMeta[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: PermissionOptionMeta[] = [];
  for (const item of raw) {
    if (
      isRecord(item) &&
      typeof item.optionId === 'string' &&
      typeof item.name === 'string' &&
      typeof item.kind === 'string'
    ) {
      result.push({ optionId: item.optionId, name: item.name, kind: item.kind });
    }
  }
  return result;
}

function extractPermissionTitle(toolCall: unknown): string {
  if (!isRecord(toolCall)) {
    return 'Tool action';
  }
  if (typeof toolCall.title === 'string' && toolCall.title.trim()) {
    return toolCall.title.trim();
  }
  if (typeof toolCall.name === 'string' && toolCall.name.trim()) {
    return toolCall.name.trim();
  }
  return 'Tool action';
}

function isRejectDecision(optionId: string | null, options: PermissionOptionMeta[]): boolean {
  if (!optionId) {
    return true;
  }
  const matched = options.find((opt) => opt.optionId === optionId);
  if (matched) {
    return matched.kind === 'reject_once' || matched.kind === 'reject_always';
  }
  const lower = optionId.toLowerCase();
  return lower.includes('deny') || lower.includes('reject') || lower.includes('cancel');
}

function normalizeRelativePath(filePath: string, cwd: string | null): string {
  if (!cwd) {
    return filePath;
  }
  const prefix = cwd.endsWith('/') ? cwd : `${cwd}/`;
  if (filePath.startsWith(prefix)) {
    return filePath.slice(prefix.length);
  }
  return filePath;
}

function actorKey(actor: ActorId): string {
  if (typeof actor === 'string') {
    return actor;
  }
  return `subagent:${actor.subagent}`;
}

function countLines(text: string): number {
  if (!text) {
    return 0;
  }
  return text.split('\n').length;
}

function extractDiffStats(
  content: unknown,
): Array<{ path: string; added: number; removed: number; status: 'added' | 'modified' | 'deleted' }> {
  if (!Array.isArray(content)) {
    return [];
  }
  const result: Array<{ path: string; added: number; removed: number; status: 'added' | 'modified' | 'deleted' }> = [];
  for (const item of content) {
    if (!isRecord(item) || item.type !== 'diff' || typeof item.path !== 'string' || !item.path) {
      continue;
    }
    const oldText = typeof item.oldText === 'string' ? item.oldText : null;
    const newText = typeof item.newText === 'string' ? item.newText : null;
    const status: 'added' | 'modified' | 'deleted' =
      oldText === null ? 'added' : newText === null ? 'deleted' : 'modified';
    const added = newText ? countLines(newText) : 0;
    const removed = oldText ? countLines(oldText) : 0;
    result.push({ path: item.path, added, removed, status });
  }
  return result;
}

function formatEffortForRound(round: RoundView): string {
  const { requested, applied, limit, clamped } = round.effort;
  if (clamped && applied) {
    return limit ? `${requested} → ${applied} (limit ${limit})` : `${requested} → ${applied}`;
  }
  if (applied) {
    return applied;
  }
  return requested || '';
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

function formatTokenCount(total: number): string {
  return `${total.toLocaleString('en-US')} tokens`;
}

function notAppliedReason(stage: StageView, round: RoundView | undefined): FileNotAppliedReason | undefined {
  const latest = !round || round === stage.rounds.at(-1);
  const disposition = round?.disposition || (latest ? stage.disposition : null);
  const resolved = round?.resolved ?? (latest ? stage.resolved : null);
  const status = round?.status ?? stage.status;
  if (status === 'running') return 'running';
  if (disposition === 'published') return undefined;
  if (disposition === 'discarded' || resolved === 'workspace discard' || (latest && stage.status === 'discarded')) {
    return 'discarded';
  }
  if (latest && !disposition && stage.published === true) return undefined;
  if (status === 'foreign' || (latest && stage.status === 'foreign')) return 'foreign';
  if (disposition === 'refused') return 'refused';
  if (disposition === 'retained' || (latest && (stage.status === 'kept' || stage.reason === 'workspace_kept'))) {
    return 'kept';
  }
  if (status === 'quota' || status === 'interrupted' || status === 'failed') return status;
  if (latest && stage.workspaceKept) return 'kept';
  if (latest && (stage.status === 'failed' || stage.status === 'not ready')) return 'failed';
  if (latest && (stage.status === 'quota' || stage.status === 'interrupted' || stage.status === 'running')) return stage.status;
  return !disposition && stageIsApplied(stage) ? undefined : 'unconfirmed';
}

function stageFileEvidence(stage: StageView) {
  const roundsWithEvidence = stage.rounds.filter((round) => round.files !== undefined);
  const evidence = roundsWithEvidence.flatMap((round) => (round.files ?? []).map((file) => ({ file, round })));
  const missingApplied = stage.rounds.filter((round) => round.files === undefined && !notAppliedReason(stage, round));
  const missing = missingApplied.length === 1 ? missingApplied[0] : undefined;
  if (missing) {
    const knownPaths = new Set(evidence.filter(({ round }) => !notAppliedReason(stage, round)).map(({ file }) => file.path));
    return [...evidence, ...stage.files.filter((file) => !knownPaths.has(file.path)).map((file) => ({
      file: { ...file, round: missing.n }, round: missing,
    }))];
  }
  if (roundsWithEvidence.length > 0) return evidence;

  const latest = stage.rounds.at(-1);
  const fallback = [...stage.rounds].reverse().find((round) => round.status !== 'quota') ?? latest;
  return stage.files.map((file) => ({
    file,
    round: stage.rounds.find((round) => round.n === file.round) ?? fallback,
  }));
}

export function buildActivity(
  events: LoggedEvent[],
  stages: StageView[],
  subagents: SubagentRun[],
  team: Team,
  plan: PlanView | null,
): Activity {
  const projection = createActivityProjection();
  const references = createStageReferenceProjection();
  for (const event of events) {
    projection.observe(event);
    references.observe(event);
  }
  return projection.snapshot(stages, subagents, team, plan, references.snapshot());
}

export function createActivityProjection() {
  const eventTimeline: Array<{ entry: TimelineEntry; order: number; rawPermission: boolean }> = [];
  let orderCounter = 0;
  const pushTimeline = (entry: TimelineEntry, rawPermission = false): void => {
    eventTimeline.push({ entry, order: orderCounter, rawPermission });
    orderCounter += 1;
  };

  let sessionStarted = false;
  let sessionCwd: string | null = null;
  let rootSessionId: string | null = null;
  const pendingLoadIds = new Set<string | number>();

  let userMessages = 0;
  let userApprovals = 0;
  let completedTurns = 0;
  let hasOpenTurnActivity = false;
  const coordToolCallIds = new Set<string>();

  let coordCostTotal = 0;
  let coordCostSegment = 0;
  let hasCoordCost = false;
  let coordTokens = 0;
  const coordinatorTurns: CoordinatorTurn[] = [];
  let openTurn: { requestId: string | number | null; startedAt: string; costBefore: number } | null = null;

  const coordCostSoFar = (): number => coordCostTotal + coordCostSegment;
  const closeTurn = (endedAt: string | null, tokens: number | null): void => {
    if (!openTurn) {
      return;
    }
    coordinatorTurns.push({
      startedAt: openTurn.startedAt,
      endedAt,
      tokens,
      costUsd: hasCoordCost ? Math.max(0, coordCostSoFar() - openTurn.costBefore) : null,
    });
    openTurn = null;
  };
  const isOpenTurnRequest = (id: unknown): boolean =>
    openTurn !== null && (openTurn.requestId === null || openTurn.requestId === id);

  let hasAppPermissionEvents = false;
  let rawApprovals = 0;
  const appPermissions = new Map<string, { title: string; options: PermissionOptionMeta[] }>();
  const rawPermissions = new Map<string, { title: string; options: PermissionOptionMeta[] }>();

  const trackedTools = new Map<string, TrackedToolCall>();
  const trackedSubagents = new Map<string, TrackedSubagent>();
  const childSessionToSubagentId = new Map<string, string>();

  const ensureTrackedSubagent = (id: string, at: string | null): TrackedSubagent => {
    let existing = trackedSubagents.get(id);
    if (!existing) {
      existing = {
        id,
        type: 'subagent',
        description: null,
        model: null,
        effort: null,
        requestedEffort: null,
        startedAt: at,
      };
      trackedSubagents.set(id, existing);
    } else if (!existing.startedAt && at) {
      existing.startedAt = at;
    }
    return existing;
  };

  function observe(event: LoggedEvent): void {
    if (!hasAppPermissionEvents && event.dir === 'app' && (
      event.kind === 'permission.answered' || event.kind === 'permission.auto' || event.kind === 'permission.expired'
    )) {
      hasAppPermissionEvents = true;
      rawPermissions.clear();
    }
    const payload = event.payload;
    if (!isRecord(payload)) {
      return;
    }

    if (event.dir === 'app') {
      if (event.kind === 'status' && typeof payload.status === 'string') {
        if (payload.status === 'starting' && !sessionStarted) {
          sessionStarted = true;
          pushTimeline({
            at: event.at,
            actor: 'user',
            kind: 'session',
            title: 'Session started',
            detail: null,
            tone: 'neutral',
          });
        } else if (payload.status === 'disconnected') {
          pushTimeline({
            at: event.at,
            actor: 'coordinator',
            kind: 'status',
            title: 'Agent disconnected',
            detail: typeof payload.code === 'number' ? `exit ${payload.code}` : null,
            tone: 'err',
          });
        } else if (payload.status === 'error') {
          pushTimeline({
            at: event.at,
            actor: 'coordinator',
            kind: 'status',
            title: 'Session error',
            detail: typeof payload.message === 'string' ? payload.message : null,
            tone: 'err',
          });
        }
      } else if (event.kind === 'permission.request' && typeof payload.permissionId === 'string') {
        appPermissions.set(payload.permissionId, {
          title: extractPermissionTitle(payload.toolCall),
          options: parsePermissionOptions(payload.options),
        });
      } else if (event.kind === 'permission.answered' && typeof payload.permissionId === 'string') {
        const meta = appPermissions.get(payload.permissionId);
        const title = meta?.title ?? 'Tool action';
        const optionId = typeof payload.optionId === 'string' ? payload.optionId : null;
        if (payload.outcome === 'selected' && !isRejectDecision(optionId, meta?.options ?? [])) {
          userApprovals += 1;
          const optName = meta?.options.find((opt) => opt.optionId === optionId)?.name ?? optionId;
          pushTimeline({
            at: event.at,
            actor: 'user',
            kind: 'permission',
            title: `Approved: ${title}`,
            detail: optName,
            tone: 'ok',
          });
        } else {
          pushTimeline({
            at: event.at,
            actor: 'user',
            kind: 'permission',
            title: `Denied: ${title}`,
            detail: null,
            tone: 'warn',
          });
        }
      } else if (event.kind === 'permission.auto' && typeof payload.permissionId === 'string') {
        const title = extractPermissionTitle(payload.toolCall);
        pushTimeline({
          at: event.at,
          actor: 'coordinator',
          kind: 'permission',
          title: `Auto-allowed: ${title}`,
          detail: 'Permission rule',
          tone: 'neutral',
        });
      } else if (event.kind === 'permission.expired' && typeof payload.permissionId === 'string') {
        const meta = appPermissions.get(payload.permissionId);
        pushTimeline({
          at: event.at,
          actor: 'user',
          kind: 'permission',
          title: `Permission expired: ${meta?.title ?? 'Tool action'}`,
          detail: null,
          tone: 'warn',
        });
      }
      return;
    }

    if (event.dir === 'out') {
      if (event.kind === 'session/new') {
        if (isRecord(payload.params) && typeof payload.params.cwd === 'string') {
          sessionCwd = payload.params.cwd;
        }
        if (!sessionStarted) {
          sessionStarted = true;
          pushTimeline({
            at: event.at,
            actor: 'user',
            kind: 'session',
            title: 'Session started',
            detail: null,
            tone: 'neutral',
          });
        }
        return;
      }

      if (event.kind === 'session/load') {
        coordCostTotal += coordCostSegment;
        coordCostSegment = 0;
        if (typeof payload.id === 'string' || typeof payload.id === 'number') {
          pendingLoadIds.add(payload.id);
        }
        if (isRecord(payload.params)) {
          if (typeof payload.params.sessionId === 'string') {
            rootSessionId = payload.params.sessionId;
          }
          if (typeof payload.params.cwd === 'string') {
            sessionCwd = payload.params.cwd;
          }
        }
        return;
      }

      if (event.kind === 'session/prompt' && isRecord(payload.params)) {
        if (typeof payload.params.sessionId === 'string' && rootSessionId === null) {
          rootSessionId = payload.params.sessionId;
        }
        closeTurn(event.at, null);
        openTurn = {
          requestId: typeof payload.id === 'string' || typeof payload.id === 'number' ? payload.id : null,
          startedAt: event.at,
          costBefore: hasCoordCost ? coordCostSoFar() : 0,
        };
        const text = extractTextFromBlocks(payload.params.prompt);
        if (text) {
          userMessages += 1;
          pushTimeline({
            at: event.at,
            actor: 'user',
            kind: 'message',
            title: truncateLine(text),
            detail: null,
            tone: 'neutral',
          });
        }
        return;
      }

      if (!hasAppPermissionEvents && event.kind === 'rpc.result') {
        const rpcId =
          typeof payload.id === 'string' || typeof payload.id === 'number' ? String(payload.id) : null;
        if (rpcId && isRecord(payload.result) && isRecord(payload.result.outcome)) {
          const outcome = payload.result.outcome;
          const meta = rawPermissions.get(rpcId);
          const title = meta?.title ?? 'Tool action';
          const optionId = typeof outcome.optionId === 'string' ? outcome.optionId : null;
          if (outcome.outcome === 'selected' && !isRejectDecision(optionId, meta?.options ?? [])) {
            rawApprovals += 1;
            const optName = meta?.options.find((opt) => opt.optionId === optionId)?.name ?? optionId;
            pushTimeline({
              at: event.at,
              actor: 'user',
              kind: 'permission',
              title: `Approved: ${title}`,
              detail: optName,
              tone: 'ok',
            }, true);
          } else {
            pushTimeline({
              at: event.at,
              actor: 'user',
              kind: 'permission',
              title: `Denied: ${title}`,
              detail: null,
              tone: 'warn',
            }, true);
          }
        }
      }
      return;
    }

    if (event.kind === 'rpc.result') {
      if (typeof payload.id === 'string' || typeof payload.id === 'number') {
        pendingLoadIds.delete(payload.id);
      }
      if (isRecord(payload.result)) {
        if (typeof payload.result.sessionId === 'string') {
          rootSessionId = payload.result.sessionId;
        }
        let turnTokens: number | null = null;
        if (isRecord(payload.result.usage)) {
          const total = payload.result.usage.totalTokens;
          if (typeof total === 'number' && Number.isFinite(total) && total > 0) {
            coordTokens += total;
            turnTokens = total;
          }
        }
        if (typeof payload.result.stopReason === 'string') {
          completedTurns += 1;
          hasOpenTurnActivity = false;
          if (isOpenTurnRequest(payload.id)) {
            closeTurn(event.at, turnTokens);
          }
        }
      }
      return;
    }

    if (event.kind === 'rpc.error') {
      if (typeof payload.id === 'string' || typeof payload.id === 'number') {
        pendingLoadIds.delete(payload.id);
      }
      if (openTurn?.requestId === payload.id) {
        closeTurn(event.at, null);
      }
      return;
    }

    if (!hasAppPermissionEvents && event.kind === 'session/request_permission') {
      const rpcId =
        typeof payload.id === 'string' || typeof payload.id === 'number' ? String(payload.id) : null;
      const params = isRecord(payload.params) ? payload.params : null;
      if (rpcId) {
        rawPermissions.set(rpcId, {
          title: extractPermissionTitle(params?.toolCall ?? null),
          options: parsePermissionOptions(params?.options),
        });
      }
      return;
    }

    if (event.kind !== 'session/update' || !isRecord(payload.params) || !isRecord(payload.params.update)) {
      return;
    }
    if (pendingLoadIds.size > 0) {
      return;
    }

    const updateSessionId = typeof payload.params.sessionId === 'string' ? payload.params.sessionId : null;
    const update = payload.params.update;
    const claudeCode = getClaudeCodeMeta(update);
    const parentToolUseId =
      typeof claudeCode?.parentToolUseId === 'string'
        ? claudeCode.parentToolUseId
        : typeof update.parentToolCallId === 'string'
          ? update.parentToolCallId
          : null;

    let ownerSubagentId: string | null = null;
    if (parentToolUseId) {
      ownerSubagentId = parentToolUseId;
      ensureTrackedSubagent(parentToolUseId, event.at);
    } else if (rootSessionId !== null && updateSessionId !== null && updateSessionId !== rootSessionId) {
      ownerSubagentId = childSessionToSubagentId.get(updateSessionId) ?? updateSessionId;
      ensureTrackedSubagent(ownerSubagentId, event.at);
    }

    const sessionUpdate = update.sessionUpdate;
    if (typeof sessionUpdate !== 'string') {
      return;
    }

    if (ownerSubagentId === null) {
      if (sessionUpdate === 'agent_message_chunk' || sessionUpdate === 'agent_thought_chunk') {
        hasOpenTurnActivity = true;
      } else if (sessionUpdate === 'usage_update') {
        if (isRecord(update.cost) && (update.cost.currency === undefined || update.cost.currency === 'USD') &&
            typeof update.cost.amount === 'number' && Number.isFinite(update.cost.amount)) {
          const amount = update.cost.amount;
          if (hasCoordCost && amount < coordCostSegment) {
            coordCostTotal += coordCostSegment;
            coordCostSegment = amount;
          } else {
            coordCostSegment = Math.max(coordCostSegment, amount);
          }
          hasCoordCost = true;
        }
      } else if (sessionUpdate === 'plan') {
        const count = Array.isArray(update.entries) ? update.entries.length : 0;
        pushTimeline({
          at: event.at,
          actor: 'coordinator',
          kind: 'plan',
          title: 'Plan updated',
          detail: count > 0 ? `${count} ${count === 1 ? 'step' : 'steps'}` : null,
          tone: 'neutral',
        });
      } else if (sessionUpdate === 'subagent_update') {
        const childId = typeof update.sessionId === 'string' ? update.sessionId : '';
        if (childId) {
          const sub = ensureTrackedSubagent(childId, event.at);
          const desc =
            typeof update.title === 'string' && update.title
              ? update.title
              : typeof update.description === 'string' && update.description
                ? update.description
                : null;
          if (desc) {
            sub.description = desc;
          }
          childSessionToSubagentId.set(childId, childId);
        }
      }
    }

    if (sessionUpdate === 'tool_call' || sessionUpdate === 'tool_call_update') {
      const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
      if (!toolCallId) {
        return;
      }

      if (ownerSubagentId === null) {
        hasOpenTurnActivity = true;
        coordToolCallIds.add(toolCallId);

        if (isAgentToolUpdate(update) || trackedSubagents.has(toolCallId)) {
          const sub = ensureTrackedSubagent(toolCallId, event.at);
          if (isRecord(update.rawInput)) {
            if (typeof update.rawInput.subagent_type === 'string' && update.rawInput.subagent_type) {
              sub.type = update.rawInput.subagent_type;
            }
            if (typeof update.rawInput.description === 'string' && update.rawInput.description.trim()) {
              sub.description = update.rawInput.description.trim();
            }
          }
          if (Array.isArray(update.content)) {
            for (const block of update.content) {
              if (isRecord(block) && block.type === 'session' && typeof block.sessionId === 'string') {
                childSessionToSubagentId.set(block.sessionId, toolCallId);
              }
            }
          }
          const toolResponse = claudeCode && isRecord(claudeCode.toolResponse) ? claudeCode.toolResponse : null;
          if (toolResponse) {
            if (typeof toolResponse.agentType === 'string' && toolResponse.agentType) {
              sub.type = toolResponse.agentType;
            }
            if (typeof toolResponse.resolvedModel === 'string' && toolResponse.resolvedModel) {
              sub.model = toolResponse.resolvedModel;
            }
          }
        }


      }

      let tool = trackedTools.get(toolCallId);
      if (!tool) {
        tool = {
          id: toolCallId,
          kind: typeof update.kind === 'string' && update.kind ? update.kind : 'other',
          status: typeof update.status === 'string' && update.status ? update.status : 'pending',
          changedAt: event.at,
          changedSeq: event.seq,
          ownerSubagentId,
          locations: new Set(),
          diffStats: new Map(),
        };
        trackedTools.set(toolCallId, tool);
      } else {
        if (typeof update.kind === 'string' && update.kind) {
          tool.kind = update.kind;
        }
        if (typeof update.status === 'string' && update.status && update.status !== tool.status) {
          tool.status = update.status;
          tool.changedAt = event.at;
          tool.changedSeq = event.seq;
        }
        if (ownerSubagentId && !tool.ownerSubagentId) {
          tool.ownerSubagentId = ownerSubagentId;
        }
      }

      if (Array.isArray(update.locations)) {
        for (const loc of update.locations) {
          if (isRecord(loc) && typeof loc.path === 'string' && loc.path.trim()) {
            tool.locations.add(loc.path.trim());
          }
        }
      }
      for (const diff of extractDiffStats(update.content)) {
        tool.locations.add(diff.path);
        tool.diffStats.set(diff.path, {
          added: diff.added,
          removed: diff.removed,
          status: diff.status,
        });
      }
    }
  }

  function snapshot(
    stages: StageView[],
    subagents: SubagentRun[],
    team: Team,
    plan: PlanView | null,
    references: StageReference[],
  ): Activity {
    const stageStartAtByStageId = new Map(references.map((link) => [link.stageId, link.startedAt]));
    const tracked = new Map([...trackedSubagents].map(([id, sub]) => [id, { ...sub }]));
    const timeline = eventTimeline.filter((item) => !hasAppPermissionEvents || !item.rawPermission);
    let order = orderCounter;
    const pushSnapshotTimeline = (entry: TimelineEntry): void => {
      timeline.push({ entry, order: order++, rawPermission: false });
    };

    for (const run of subagents) {
      const existing = tracked.get(run.id);
      if (existing) {
        existing.type = run.type || existing.type;
        existing.model = run.model ?? existing.model;
        existing.effort = run.effort;
        existing.requestedEffort = run.requestedEffort;
        existing.startedAt = run.startedAt ?? existing.startedAt;
      } else {
        tracked.set(run.id, {
          id: run.id,
          type: run.type,
          description: null,
          model: run.model,
          effort: run.effort,
          requestedEffort: run.requestedEffort,
          startedAt: run.startedAt,
        });
      }
    }

    const mergedSubagents: SubagentRun[] = [...tracked.values()].map((sub) => ({
      id: sub.id,
      type: sub.type,
      model: sub.model,
      effort: sub.effort,
      requestedEffort: sub.requestedEffort,
      startedAt: sub.startedAt,
    }));

    const claudeLimit = effectiveImplementerLimit({ backend: 'claude' }, null, team);
    const warnings: string[] = [];

    const backendUsage = new Map<Backend, CostObservation[]>();
    const backendFiles = new Map<Backend, Set<string>>();

    const ensureBackend = (backend: Backend): void => {
      if (!backendUsage.has(backend)) {
        backendUsage.set(backend, []);
        backendFiles.set(backend, new Set());
      }
    };

    const files: ActivityFileChange[] = [];
    const fileDedup = new Set<string>();

    for (const stage of stages) {
      const stageStartAt =
        stageStartAtByStageId.get(stage.id) ??
        stage.rounds.find((round) => round.startedAt)?.startedAt ??
        '';

      if (stage.rounds.length === 0) {
        pushSnapshotTimeline({
          at: stageStartAt,
          actor: 'coordinator',
          kind: 'stage',
          title: stage.title,
          detail: stage.status,
          tone:
            stage.status === 'failed' || stage.status === 'foreign'
              ? 'err'
              : stage.status === 'quota'
                ? 'warn'
                : 'neutral',
        });
      }

      for (const skip of stage.skipped) {
        const backend = skip.backend as Backend;
        const route = implementerRouteKey({ backend, subscriptionId: skip.subscriptionId });
        const account = skip.accountName ? `${skip.accountName} (${route})` : route;
        pushSnapshotTimeline({
          at: stageStartAt,
          actor: backend,
          kind: 'fallback',
          title: `Skipped ${account}${skip.model ? ` ${skip.model}` : ''}`,
          detail: skip.reason,
          tone: 'warn',
        });
      }

      for (const round of stage.rounds) {
        ensureBackend(round.backend);
        backendUsage.get(round.backend)?.push({ round, stageId: stage.id });

        const limit = effectiveImplementerLimit(round, round.effort.limit, team);
        const overLimit = isRoundOverLimit(round, limit);
        const route = implementerRouteKey(round);
        const account = round.accountName ? `${round.accountName} (${route})` : route;
        if (overLimit) {
          const applied = round.effort.applied ?? round.effort.requested;
          warnings.push(
            `Stage "${stage.title}" round ${round.n} (${route}) ran at ${applied}, above limit ${limit ?? 'allowed'}`,
          );
        }

        const roundAt = round.startedAt ?? stageStartAt;
        const effortText = formatEffortForRound(round);
        const detailParts = [effortText, round.status].filter((part) => part.length > 0);
        if (round.costUsd !== null) {
          const amount = `${round.costLowerBound ? '≥ ' : ''}$${round.costUsd.toFixed(round.costUsd < 0.01 ? 4 : 2)}`;
          detailParts.push(round.costBasis ? `${amount} (${COST_BASIS_LABEL[round.costBasis]})` : amount);
        } else if (round.tokens) {
          detailParts.push(round.tokens);
        }

        pushSnapshotTimeline({
          at: roundAt,
          actor: round.backend,
          kind: 'round',
          title: `${stage.title} · round ${round.n} (${account}${round.model ? ` ${round.model}` : ''})`,
          detail: detailParts.join(' · ') || null,
          tone: overLimit
            ? 'err'
            : round.status === 'ok'
              ? 'ok'
              : round.status === 'quota'
                ? 'warn'
                : round.status === 'failed' || round.status === 'foreign'
                  ? 'err'
                  : 'neutral',
        });

        for (const fallback of round.fallbacks) {
          pushSnapshotTimeline({
            at: roundAt,
            actor: round.backend,
            kind: 'fallback',
            title: fallback,
            detail: stage.title,
            tone: 'warn',
          });
        }
      }

      for (const { file, round: matchedRound } of stageFileEvidence(stage)) {
        const reason = notAppliedReason(stage, matchedRound);
        const applied = reason === undefined;
        const latest = !matchedRound || matchedRound === stage.rounds.at(-1);
        const resolvedAt = latest && stage.resolved ? stage.updatedAt : null;
        const changedAt = resolvedAt ?? matchedRound?.resolvedAt ?? matchedRound?.endedAt ??
          matchedRound?.startedAt ?? (latest ? stage.updatedAt : null) ?? (stageStartAt || null);
        const actor: ActorId = matchedRound ? matchedRound.backend : 'coordinator';
        const actorLabel = matchedRound
          ? file.round !== null
            ? `${matchedRound.backend} · round ${file.round}`
            : matchedRound.backend
          : stage.title;

        if (matchedRound && applied) {
          ensureBackend(matchedRound.backend);
          backendFiles.get(matchedRound.backend)?.add(file.path);
        }

        const key = `${file.path}\0${actorKey(actor)}\0${stage.id}\0${String(file.round)}`;
        if (!fileDedup.has(key)) {
          fileDedup.add(key);
          files.push({
            ...file,
            actor,
            actorLabel,
            stageId: stage.id,
            applied,
            changedAt,
            ...(reason ? { notAppliedReason: reason } : {}),
          });
        }
      }
    }

    for (const tool of [...trackedTools.values()].sort((a, b) => a.changedSeq - b.changedSeq)) {
      if (tool.kind !== 'edit' || tool.status === 'failed' || tool.locations.size === 0) {
        continue;
      }
      const subagent = tool.ownerSubagentId ? tracked.get(tool.ownerSubagentId) : undefined;
      const actor: ActorId = subagent ? { subagent: subagent.type } : 'coordinator';
      const actorLabel = subagent ? subagent.type : 'coordinator';
      const applied = tool.status === 'completed';

      for (const rawPath of tool.locations) {
        const normalizedPath = normalizeRelativePath(rawPath, sessionCwd);
        const stats = tool.diffStats.get(rawPath);
        const key = `${normalizedPath}\0${tool.id}`;
        if (!fileDedup.has(key)) {
          fileDedup.add(key);
          files.push({
            path: normalizedPath,
            added: stats?.added ?? 0,
            removed: stats?.removed ?? 0,
            status: stats?.status ?? 'modified',
            round: null,
            actor,
            actorLabel,
            stageId: null,
            applied,
            changedAt: tool.changedAt,
            ...(applied ? {} : { notAppliedReason: 'running' }),
          });
        }
      }
    }

    const subagentRunsByType = new Map<string, number>();
    const subagentTypeOrder: string[] = [];

    for (const sub of tracked.values()) {
      if (!subagentRunsByType.has(sub.type)) {
        subagentRunsByType.set(sub.type, 0);
        subagentTypeOrder.push(sub.type);
      }
      subagentRunsByType.set(sub.type, (subagentRunsByType.get(sub.type) ?? 0) + 1);

      const isImplementer = sub.type.endsWith('implementer');
      const subOverLimit =
        isImplementer &&
        claudeLimit !== null &&
        isEffort(sub.effort) &&
        EFFORT_RANK[sub.effort] > EFFORT_RANK[claudeLimit];

      if (subOverLimit) {
        warnings.push(
          `Subagent ${sub.type} (${sub.id}) ran at ${sub.effort}, above claude limit ${claudeLimit}`,
        );
      }

      const detailParts: string[] = [];
      if (sub.model) {
        detailParts.push(sub.model);
      }
      if (sub.requestedEffort && sub.effort && sub.requestedEffort !== sub.effort) {
        detailParts.push(`${sub.requestedEffort} → ${sub.effort}`);
      } else if (sub.effort) {
        detailParts.push(sub.effort);
      }

      pushSnapshotTimeline({
        at: sub.startedAt ?? '',
        actor: { subagent: sub.type },
        kind: 'subagent',
        title: sub.description ? `${sub.type} · ${sub.description}` : sub.type,
        detail: detailParts.join(' · ') || null,
        tone: subOverLimit ? 'err' : 'neutral',
      });
    }

    const coordCostUsd = hasCoordCost ? coordCostTotal + coordCostSegment : null;
    const turns = completedTurns + (hasOpenTurnActivity ? 1 : 0);
    const cost: CostLine[] = [];

    if (coordCostUsd !== null || coordTokens > 0) {
      cost.push({
        backend: team.coordinator.backend,
        label: team.coordinator.backend,
        basis: 'coordinator_reported',
        costUsd: coordCostUsd,
        tokens: coordTokens > 0 ? formatTokenCount(coordTokens) : null,
        rounds: 0,
      });
    }

    const actors: ActorSummary[] = [
      {
        actor: 'user',
        label: 'You',
        counts: { messages: userMessages, approvals: userApprovals + (hasAppPermissionEvents ? 0 : rawApprovals) },
        costUsd: null,
      },
      {
        actor: 'coordinator',
        label: `${team.coordinator.backend} ${team.coordinator.model}`,
        counts: { turns, toolCalls: coordToolCallIds.size, stages: stages.length },
        costUsd: coordCostUsd,
        costBasis: 'coordinator_reported',
      },
    ];

    for (const [backend, observations] of backendUsage) {
      const lines = summarizeImplementerCosts(backend, observations);
      cost.push(...lines);
      const bases = lines.filter((line) => line.basis || line.costUsd !== null);
      const actorCost = bases.length === 1 ? bases[0] : undefined;
      actors.push({
        actor: backend,
        label: backend,
        counts: {
          rounds: observations.length,
          files: backendFiles.get(backend)?.size ?? 0,
        },
        costUsd: actorCost?.costUsd ?? null,
        costBasis: actorCost?.basis ?? null,
        costLowerBound: actorCost?.lowerBound ?? false,
      });
    }

    for (const type of subagentTypeOrder) {
      actors.push({
        actor: { subagent: type },
        label: type,
        counts: { runs: subagentRunsByType.get(type) ?? 0 },
        costUsd: null,
      });
    }

    timeline.sort((a, b) => {
      const aMs = a.entry.at ? Date.parse(a.entry.at) : Number.NaN;
      const bMs = b.entry.at ? Date.parse(b.entry.at) : Number.NaN;
      const aValid = Number.isFinite(aMs);
      const bValid = Number.isFinite(bMs);
      if (aValid && bValid && aMs !== bMs) {
        return aMs - bMs;
      }
      if (aValid && !bValid) {
        return -1;
      }
      if (!aValid && bValid) {
        return 1;
      }
      return a.order - b.order;
    });

    const currentTurn = openTurn ? {
      startedAt: openTurn.startedAt,
      endedAt: null,
      tokens: null,
      costUsd: hasCoordCost ? Math.max(0, coordCostSoFar() - openTurn.costBefore) : null,
    } : null;

    return {
      actors,
      timeline: timeline.map((item) => item.entry),
      files,
      cost,
      coordinatorTurns: currentTurn ? [...coordinatorTurns, currentTurn] : [...coordinatorTurns],
      warnings,
      subagents: mergedSubagents,
      stages,
      plan,
    };
  }

  return { observe, snapshot };
}
