import fs from 'node:fs/promises';
import path from 'node:path';
import { effectiveImplementerLimit } from '../../shared/implementerRoutes.js';
import { isSubscriptionId } from '../../shared/subscriptions.js';
import {
  implExitText,
  ROUND_STATUSES,
  STAGE_STATUSES,
  type Backend,
  type CostBasis,
  type Effort,
  type FileChange,
  type RoundStatus,
  type RoundView,
  type SkippedPick,
  type StageStatus,
  type StageView,
  type Team,
} from '../../shared/types.js';
import { parsePatch } from './patch.js';

export { implExitText };
export type { FileChange, RoundStatus, RoundView, SkippedPick, StageStatus, StageView };

export interface ParseStageOptions {
  team?: Team | null;
  directoryId?: string;
  probeStatus?: (request: StageStatusProbeRequest) => Promise<StageStatusProbeResult | null>;
}

export interface StageStatusProbeRequest {
  stageId: string;
  lastRound: number | null;
  lastChangedAt: number;
  roundIncomplete: boolean;
}

export interface StageStatusProbeResult {
  running: boolean;
  workspaceKept?: boolean;
  workspaceState?: string | null;
  nextAction?: string | null;
}

const EFFORT_RANK: Record<Effort, number> = {
  low: 0,
  medium: 1,
  high: 2,
  xhigh: 3,
  max: 4,
};

const VALID_ROUND_STATUSES = new Set<unknown>(ROUND_STATUSES);
const VALID_STAGE_STATUSES = new Set<unknown>(STAGE_STATUSES);
export const ROUND_DIR_RE = /^round-(\d+)$/;
const STAGE_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const HEADING_RE = /^#{1,6}\s+(.+)$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEffort(value: unknown): value is Effort {
  return typeof value === 'string' && Object.hasOwn(EFFORT_RANK, value);
}

function isRoundStatus(value: unknown): value is RoundStatus {
  return VALID_ROUND_STATUSES.has(value);
}

function isStageStatus(value: unknown): value is StageStatus {
  return VALID_STAGE_STATUSES.has(value);
}

async function readTextOptional(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

function optionalText(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() || null : null;
}

function optionalNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((line): line is string => typeof line === 'string') : [];
}

interface TimedSummary {
  data: Record<string, unknown>;
  mtimeMs: number;
}

async function readJsonObject(filePath: string): Promise<TimedSummary | null> {
  const file = await fs.open(filePath, 'r').catch(() => null);
  if (!file) return null;
  try {
    const [raw, stat] = await Promise.all([file.readFile('utf8'), file.stat()]);
    const data: unknown = JSON.parse(raw);
    return isRecord(data) ? { data, mtimeMs: stat.mtimeMs } : null;
  } catch {
    return null;
  } finally {
    await file.close();
  }
}

function extractTitle(promptText: string | null, fallback: string, allowFirstLine: boolean): string {
  if (!promptText) {
    return fallback;
  }
  const lines = promptText.replaceAll('\r\n', '\n').split('\n');
  let firstNonEmpty: string | null = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      continue;
    }
    if (firstNonEmpty === null) {
      firstNonEmpty = line;
    }
    const heading = HEADING_RE.exec(line);
    if (heading?.[1]) {
      return heading[1].trim();
    }
  }
  return (allowFirstLine ? firstNonEmpty : null) ?? fallback;
}

const COST_FIELDS = [
  { basis: 'estimate_go_cap', total: 'est_go_usage_usd', priced: 'est_go_usage_priced_usd', complete: 'est_go_usage_complete' },
  { basis: 'estimate_deepseek_peak', total: 'est_deepseek_cost_usd', priced: 'est_deepseek_priced_usd', complete: 'est_deepseek_complete' },
  { basis: 'api_equivalent_not_billed', total: 'api_equivalent_cost_usd', priced: null, complete: null },
] as const;

function extractCost(value: unknown): {
  costUsd: number | null;
  costBasis: CostBasis | null;
  costLowerBound: boolean;
  tokens: string | null;
} {
  const cost = isRecord(value) ? value : {};
  const tokens = optionalText(cost.tokens);
  let unavailableBasis: CostBasis | null = null;
  for (const { basis, total, priced, complete } of COST_FIELDS) {
    const amount = optionalNumber(cost[total]);
    const costUsd = amount ?? (priced ? optionalNumber(cost[priced]) : null);
    const incomplete = complete !== null && cost[complete] === false;
    if (costUsd !== null) {
      return { costUsd, costBasis: basis, costLowerBound: amount === null || incomplete, tokens };
    }
    if (Object.hasOwn(cost, total) || (priced !== null && Object.hasOwn(cost, priced)) || incomplete) {
      unavailableBasis ??= basis;
    }
  }
  return { costUsd: null, costBasis: unavailableBasis, costLowerBound: unavailableBasis !== null, tokens };
}

function parseRouteIdentity(data?: Record<string, unknown>): Pick<RoundView, 'subscriptionId' | 'accountName'> {
  if (!isSubscriptionId(data?.subscription_id)) return {};
  const accountName = optionalText(data.account_name);
  return {
    subscriptionId: data.subscription_id,
    ...(accountName && accountName.length <= 60 && !/[\x00-\x1f\x7f]/.test(accountName) ? { accountName } : {}),
  };
}

function parseSkipped(value: unknown): SkippedPick[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const result: SkippedPick[] = [];
  for (const item of value) {
    if (
      isRecord(item) &&
      typeof item.backend === 'string' &&
      typeof item.model === 'string' &&
      typeof item.reason === 'string'
    ) {
      const pick = { backend: item.backend, model: item.model, reason: item.reason, ...parseRouteIdentity(item) };
      result.push('detail' in item ? { ...pick, detail: optionalText(item.detail) } : pick);
    }
  }
  return result;
}

async function modifiedAt(filePath: string): Promise<number> {
  return (await fs.lstat(filePath).catch(() => null))?.mtimeMs ?? 0;
}

interface RoundRecord {
  view: RoundView;
  changedAt: number;
}

function patchFiles(patch: string, round: number | null): FileChange[] {
  return parsePatch(patch).map(({ path, added, removed, status }) => ({ path, added, removed, status, round }));
}

async function parseRound(
  rdir: string,
  n: number,
  team: Team | null | undefined,
): Promise<RoundRecord> {
  const [summary, backendText, modelText, effortText, startedText, legacyStartedAt, dirChangedAt, patch, marker] = await Promise.all([
    readJsonObject(path.join(rdir, 'summary.json')),
    readTextOptional(path.join(rdir, 'backend')),
    readTextOptional(path.join(rdir, 'model')),
    readTextOptional(path.join(rdir, 'effort')),
    readTextOptional(path.join(rdir, 'started_at')),
    modifiedAt(path.join(rdir, 'round.start')),
    modifiedAt(rdir),
    readTextOptional(path.join(rdir, 'changes.patch')),
    readTextOptional(path.join(rdir, 'resolved')),
  ]);
  const candidate = summary?.data;
  const data = candidate?.round == null || candidate.round === n ? candidate : undefined;
  const model = isRecord(data?.model) ? data.model : null;
  const effort = isRecord(data?.effort) ? data.effort : null;
  const backend = (optionalText(data?.backend) ?? optionalText(backendText) ?? '') as Backend;
  const summaryStatus = data?.status;
  const status = isRoundStatus(summaryStatus)
    ? data?.reason === 'interrupted' ? 'interrupted' : summaryStatus
    : 'running';
  const recordedIdentity = parseRouteIdentity(data);
  const subscription = backend && status === 'running' && !recordedIdentity.subscriptionId
    ? await readJsonObject(path.join(rdir, 'subscription.json'))
    : null;
  const routeIdentity = subscription?.data.schema === 1 ? parseRouteIdentity(subscription.data) : recordedIdentity;
  const fallbackEffort = optionalText(effortText);
  const requested = isEffort(effort?.requested)
    ? effort.requested
    : isEffort(fallbackEffort)
      ? fallbackEffort
      : '' as Effort;
  const applied = isEffort(effort?.applied) ? effort.applied : null;
  const recordedLimit = effort?.limit;
  const limit = recordedLimit === null || isEffort(recordedLimit) ? recordedLimit
    : routeIdentity.subscriptionId ? undefined : null;
  const effectiveLimit = effectiveImplementerLimit({ backend, ...routeIdentity }, limit, team);
  const overLimit = applied !== null && effectiveLimit !== null && EFFORT_RANK[applied] > EFFORT_RANK[effectiveLimit];
  const startedAt = optionalText(data?.started_at) ?? optionalText(startedText) ??
    (legacyStartedAt ? new Date(legacyStartedAt).toISOString() : null);
  const disposition = status === 'running' ? null : optionalText(data?.disposition);
  const resolved = status === 'running' ? null : optionalText(data?.resolved);
  const resolutionFileAt = resolved && resolved === optionalText(marker) ? await modifiedAt(path.join(rdir, 'resolved')) : 0;
  const discarded = disposition === 'discarded' || (disposition === null && status === 'quota') ||
    optionalText(marker) === 'workspace discard' || resolved === 'workspace discard';
  const evidence = discarded ? (await readTextOptional(path.join(rdir, 'reverted.patch'))) ?? patch : patch;

  return {
    changedAt: Math.max(dirChangedAt, summary?.mtimeMs ?? 0, subscription?.mtimeMs ?? 0),
    view: {
      n,
      backend,
      ...routeIdentity,
      model: optionalText(model?.resolved) ?? optionalText(model?.requested) ?? optionalText(modelText) ?? '',
      effort: { requested, applied, ...(limit === undefined ? {} : { limit }), clamped: effort?.clamped === true },
      overLimit,
      score: optionalNumber(data?.score),
      status,
      ...extractCost(data?.cost),
      startedAt,
      endedAt: optionalText(data?.ended_at),
      fallbacks: stringList(data?.fallbacks),
      notes: stringList(data?.notes),
      disposition,
      resolved,
      ...(resolutionFileAt ? { resolvedAt: new Date(resolutionFileAt).toISOString() } : {}),
      ...(evidence !== null ? { files: patchFiles(evidence, n) } : {}),
      providerStatus: optionalText(data?.provider_status),
      actualModels: optionalText(data?.models),
      sessionId: optionalText(data?.session),
    },
  };
}

function hasCurrentSummary(
  summary: TimedSummary,
  roundNums: number[],
  lastRound: RoundRecord | undefined,
  picksChangedAt: number,
  roundResolution: string | null,
): boolean {
  const { data, mtimeMs } = summary;
  const manifest = data.rounds;
  if (manifest !== undefined && (!Array.isArray(manifest) || manifest.length !== roundNums.length ||
    !roundNums.every((n, index) => manifest[index] === n))) {
    return false;
  }
  if (picksChangedAt > Math.max(mtimeMs, lastRound?.changedAt ?? 0)) return false;
  if (roundResolution && roundResolution !== optionalText(data.resolved)) {
    const settledDisposition = roundResolution === 'workspace publish' ? 'published' : 'discarded';
    if ('resolved' in data || lastRound?.view.disposition !== settledDisposition || mtimeMs < lastRound.changedAt) {
      return false;
    }
  }
  if (!lastRound) return true;
  if (lastRound.view.status === 'running') return false;
  const updated = Date.parse(optionalText(data.updated_at) ?? '');
  const ended = Date.parse(lastRound.view.endedAt ?? lastRound.view.startedAt ?? '');
  if (updated < ended) return false;
  return mtimeMs >= lastRound.changedAt || (Array.isArray(manifest) && updated >= ended);
}

async function lastStageChange(dir: string, rdir: string | null): Promise<number> {
  const dirs = rdir ? [dir, rdir] : [dir];
  const changed = await Promise.all(dirs.map(async (parent) => {
    const entries = await fs.readdir(parent, { withFileTypes: true }).catch(() => []);
    const files = entries.filter((entry) => !entry.isDirectory()).map((entry) => path.join(parent, entry.name));
    const times = await Promise.all([parent, ...files].map(async (file) => {
      const stat = await fs.lstat(file).catch(() => null);
      return stat ? Math.max(stat.mtimeMs, stat.ctimeMs) : 0;
    }));
    return Math.max(...times);
  }));
  return Math.max(...changed);
}

async function readStage(dir: string, team: Team | null | undefined, directoryId?: string): Promise<StageView> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const roundNums = entries.flatMap((entry) => {
    const match = entry.isDirectory() ? ROUND_DIR_RE.exec(entry.name) : null;
    return match ? [Number(match[1])] : [];
  }).sort((a, b) => a - b);
  const lastRoundNum = roundNums.at(-1) ?? null;
  const lastRoundDir = lastRoundNum === null ? null : path.join(dir, `round-${lastRoundNum}`);

  const [summary, repoText, taskText, promptText, patchText, records, picksAt, allowAt, marker] = await Promise.all([
    readJsonObject(path.join(dir, 'summary.json')),
    readTextOptional(path.join(dir, 'repo')),
    readTextOptional(path.join(dir, 'task')),
    readTextOptional(lastRoundDir ? path.join(dir, 'round-1', 'prompt.md') : path.join(dir, 'prompt.md')),
    readTextOptional(path.join(dir, 'changes.patch')),
    Promise.all(roundNums.map((n) => parseRound(path.join(dir, `round-${n}`), n, team))),
    modifiedAt(path.join(dir, 'picks')),
    modifiedAt(path.join(dir, 'allow')),
    lastRoundDir ? readTextOptional(path.join(lastRoundDir, 'resolved')) : null,
  ]);

  const stageSummary = summary?.data;
  const id = directoryId ?? optionalText(stageSummary?.stage_id) ?? path.basename(dir);
  const repo = optionalText(repoText) ?? optionalText(stageSummary?.repo) ?? '';
  const title = extractTitle(promptText, `Stage ${id}`, lastRoundDir !== null);
  const rounds = records.map(({ view }) => view);
  const lastRound = rounds.at(-1);
  const roundResolution = optionalText(marker) ?? lastRound?.resolved ?? null;
  const summaryCurrent = summary && hasCurrentSummary(
    summary, roundNums, records.at(-1), Math.max(picksAt, allowAt), roundResolution,
  );
  const current = summaryCurrent ? stageSummary : null;
  const summaryUpdatedAt = optionalText(current?.updated_at);
  const updatedAt = current && summary
    ? summaryUpdatedAt && Number.isFinite(Date.parse(summaryUpdatedAt))
      ? summaryUpdatedAt
      : new Date(summary.mtimeMs).toISOString()
    : null;
  const resolved = roundResolution ?? optionalText(current?.resolved);
  const finalStatus = current?.final_status;
  let status: StageStatus = isStageStatus(finalStatus) ? finalStatus : 'running';
  const reason = status === 'running' ? null : optionalText(current?.reason);
  const exitCode = status === 'running' ? null : optionalNumber(current?.exit_code);
  const published = status !== 'running' && typeof current?.published === 'boolean' ? current.published : null;
  const disposition = lastRound?.disposition ?? optionalText(current?.disposition);
  const providerStatus = lastRound?.providerStatus ?? optionalText(current?.provider_status);

  if (status === 'failed' && reason === 'interrupted') status = 'interrupted';

  const settled = published === true || resolved === 'workspace publish' || resolved === 'workspace discard' ||
    disposition === 'published' || disposition === 'discarded';
  const keptDisposition = disposition === 'retained' || disposition === 'refused' ? disposition : null;
  const legacyKept = exitCode === 9 && reason === 'workspace_kept';
  const hasCheckout = !settled && status !== 'running' && !!(await modifiedAt(path.join(dir, 'checkout')));
  const workspaceKept = !settled && (
    status === 'kept' || legacyKept || keptDisposition !== null || lastRound?.status === 'interrupted' || hasCheckout
  );
  const workspaceState = workspaceKept ? keptDisposition ?? (status === 'interrupted' ? 'interrupted' : null) : null;
  if (workspaceKept && status !== 'running' && status !== 'foreign' && status !== 'interrupted' && status !== 'discarded') {
    status = 'kept';
  }
  const nextAction = workspaceKept ? await workspaceAction(id, lastRoundDir) : null;
  const skipped = parseSkipped(current?.skipped);

  const nonQuotaRounds = rounds.filter((round) => round.status !== 'quota');
  const fileRound = nonQuotaRounds.length === 1 ? nonQuotaRounds[0]!.n : null;
  const files = patchFiles(patchText ?? '', fileRound);

  return {
    id,
    repo,
    title,
    updatedAt,
    task: optionalText(taskText) ?? optionalText(stageSummary?.task),
    rounds,
    skipped,
    status,
    reason,
    files,
    exitCode,
    published,
    disposition,
    resolved,
    providerStatus,
    workspaceKept,
    workspaceState,
    nextAction,
  };
}

async function workspaceAction(id: string, lastRoundDir: string | null): Promise<string | null> {
  if (!STAGE_ID_RE.test(id)) return null;
  const journal = lastRoundDir
    ? await fs.readdir(path.join(lastRoundDir, 'journal')).catch(() => [])
    : [];
  return `impl workspace ${id} ${journal.length > 0 ? 'recover' : 'show'}`;
}

export async function parseStage(dir: string, opts?: ParseStageOptions): Promise<StageView> {
  const view = await readStage(dir, opts?.team, opts?.directoryId);
  if (view.status !== 'running' || !opts?.probeStatus) return view;

  const latest = view.rounds.at(-1);
  const lastRound = latest?.n ?? null;
  const lastRoundDir = lastRound === null ? null : path.join(dir, `round-${lastRound}`);
  const lastChangedAt = await lastStageChange(dir, lastRoundDir);
  const result = await opts.probeStatus({
    stageId: view.id, lastRound, lastChangedAt, roundIncomplete: latest?.status === 'running',
  }).catch(() => null);
  if (!result) return view;

  const current = await readStage(dir, opts.team, opts.directoryId);
  if ((current.rounds.at(-1)?.n ?? null) !== lastRound || current.status !== 'running' ||
    lastChangedAt !== await lastStageChange(dir, lastRoundDir)) {
    return current;
  }
  const currentRound = current.rounds.at(-1);
  if (result.running === false && currentRound) {
    current.status = 'interrupted';
    current.reason = 'interrupted';
    if (currentRound.status === 'running') currentRound.status = 'interrupted';
  }
  current.workspaceKept = result.workspaceKept ?? current.workspaceKept;
  current.workspaceState = current.workspaceKept ? result.workspaceState ?? current.workspaceState : null;
  current.nextAction = result.nextAction ?? (current.workspaceKept ? await workspaceAction(current.id, lastRoundDir) : null);
  return current;
}
