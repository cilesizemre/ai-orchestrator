import type { PlanTask, PlanView, StageView } from '../../shared/types.js';
import { presentStage } from '../chat/stagePresentation.js';
import type { StageCallMeta } from '../chat/timeline.js';

export function groupPlanStages(stages: StageView[], plan: PlanView | null) {
  const plannedIds = new Set(plan?.tasks.map((task) => task.id));
  const byTask = new Map<string, StageView[]>();
  const unlinked: StageView[] = [];
  for (const stage of stages) {
    if (stage.task === null || !plannedIds.has(stage.task)) {
      unlinked.push(stage);
      continue;
    }
    const linked = byTask.get(stage.task);
    if (linked) {
      linked.push(stage);
    } else {
      byTask.set(stage.task, [stage]);
    }
  }
  return { byTask, unlinked };
}

export function planTaskIsDone(
  task: PlanTask,
  linkedStages: StageView[],
  calls?: ReadonlyMap<string, StageCallMeta>,
): boolean {
  if (linkedStages.length === 0) return task.done;
  return linkedStages.some((stage) => presentStage(stage, stage.id, calls?.get(stage.id)).status === 'applied');
}
