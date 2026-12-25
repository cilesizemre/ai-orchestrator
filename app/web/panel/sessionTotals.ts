import type {
  Activity,
  ActivityCostBasis,
  ActivityFileChange,
  Backend,
  CostLine,
  PlanView,
  StageView,
} from '../../shared/types.js';
import type { StageCallMeta } from '../chat/timeline.js';
import { groupPlanStages, planTaskIsDone } from './planTasks.js';
import { sumRoundTokens } from './usage.js';

export interface CostTotal {
  basis: ActivityCostBasis | null;
  backend: Backend | null;
  usd: number;
  partial: boolean;
}

export interface SessionTotals {
  tasksDone: number;
  tasksTotal: number;
  unlinkedStageCount: number;
  fileCount: number;
  added: number;
  removed: number;
  cost: CostTotal[];
  tokens: number | null;
}

export function sumCostLines(lines: CostLine[]): CostTotal[] {
  const subtotals = new Map<string, Omit<CostTotal, 'usd'> & { usd: number | null }>();
  for (const line of lines) {
    if (line.basis === null && line.costUsd === null) continue;

    const basis = line.basis ?? null;
    const key = basis ?? line.backend;
    const subtotal = subtotals.get(key) ?? { basis, backend: basis ? null : line.backend, usd: null, partial: false };
    if (line.costUsd !== null) subtotal.usd = (subtotal.usd ?? 0) + line.costUsd;
    subtotal.partial ||= line.lowerBound === true || line.costUsd === null;
    subtotals.set(key, subtotal);
  }
  return Array.from(subtotals.values()).flatMap(({ usd, ...subtotal }) => usd === null ? [] : [{ ...subtotal, usd }]);
}

function sumTokens(activity: Activity | undefined, stages: StageView[]): number | null {
  const counts = [
    ...(activity?.coordinatorTurns ?? []).map((turn) => turn.tokens),
    sumRoundTokens(stages.flatMap((stage) => stage.rounds.map((round) => ({ stageId: stage.id, round })))),
  ].filter((value): value is number => value !== null);
  return counts.length > 0 ? counts.reduce((sum, value) => sum + value, 0) : null;
}

export function countTasks(stages: StageView[], plan: PlanView | null, calls?: ReadonlyMap<string, StageCallMeta>) {
  const planned = plan?.tasks ?? [];
  const { byTask, unlinked } = groupPlanStages(stages, plan);
  const done = planned.filter((task) => planTaskIsDone(task, byTask.get(task.id) ?? [], calls)).length;
  return { done, total: planned.length, unlinkedStageCount: unlinked.length };
}

export function summarizeAppliedFiles(files: ActivityFileChange[]) {
  const latestByPath = new Map<string, { added: number; removed: number; at: number }>();
  for (const file of files) {
    if (!file.applied) continue;
    const parsedAt = Date.parse(file.changedAt ?? '');
    const at = Number.isFinite(parsedAt) ? parsedAt : -Infinity;
    const previous = latestByPath.get(file.path);
    if (previous && previous.at > at) continue;
    latestByPath.set(file.path, { added: file.added, removed: file.removed, at });
  }

  let added = 0;
  let removed = 0;
  for (const file of latestByPath.values()) {
    added += file.added;
    removed += file.removed;
  }
  return { fileCount: latestByPath.size, added, removed };
}

export function computeSessionTotals(
  activity: Activity | undefined,
  stages: StageView[],
  plan: PlanView | null,
  calls?: ReadonlyMap<string, StageCallMeta>,
): SessionTotals {
  const files = summarizeAppliedFiles(activity?.files ?? []);
  const tasks = countTasks(stages, plan, calls);
  return {
    tasksDone: tasks.done,
    tasksTotal: tasks.total,
    unlinkedStageCount: tasks.unlinkedStageCount,
    ...files,
    cost: sumCostLines(activity?.cost ?? []),
    tokens: sumTokens(activity, stages),
  };
}
