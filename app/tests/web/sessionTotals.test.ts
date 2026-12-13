import { describe, expect, it } from 'vitest';
import type { PlanView, StageStatus, StageView } from '../../shared/types.js';
import { computeSessionTotals, countTasks } from '../../web/panel/sessionTotals.js';

function makeStage(id: string, status: StageStatus, task: string | null): StageView {
  return { id, repo: '/tmp/repo', title: id, task, rounds: [], skipped: [], status, reason: null, files: [] };
}

function makePlan(...done: boolean[]): PlanView {
  return {
    tasks: done.map((isDone, index) => ({ id: String(index + 1), title: `Task ${index + 1}`, done: isDone })),
    updatedAt: null,
  };
}

describe('countTasks', () => {
  it('has no task or stage counts before any work is recorded', () => {
    expect(countTasks([], null)).toEqual({ done: 0, total: 0, unlinkedStageCount: 0 });
  });

  it('counts every planned task before any stage runs', () => {
    expect(countTasks([], makePlan(false, false))).toEqual({ done: 0, total: 2, unlinkedStageCount: 0 });
  });

  it('marks a planned task done when its linked stage is ok', () => {
    expect(countTasks([makeStage('st-1', 'ok', '1')], makePlan(false, false))).toEqual({ done: 1, total: 2, unlinkedStageCount: 0 });
  });

  it('marks a planned task done when the plan says so', () => {
    expect(countTasks([], makePlan(true, false))).toEqual({ done: 1, total: 2, unlinkedStageCount: 0 });
  });

  it('counts three tasks independently of five unlinked stages', () => {
    const stages = [
      makeStage('st-1', 'ok', '1'),
      makeStage('st-a', 'ok', null),
      makeStage('st-b', 'failed', '9'),
      makeStage('st-c', 'kept', null),
      makeStage('st-d', 'ok', null),
      makeStage('st-e', 'foreign', null),
    ];
    expect(countTasks(stages, makePlan(false, false, false))).toEqual({ done: 1, total: 3, unlinkedStageCount: 5 });
  });

  it('keeps a planned task open when its linked stage failed', () => {
    expect(countTasks([makeStage('st-1', 'failed', '1')], makePlan(false))).toEqual({ done: 0, total: 1, unlinkedStageCount: 0 });
  });

  it('counts a task once when several stages link to it', () => {
    const stages = [makeStage('st-1', 'failed', '1'), makeStage('st-2', 'ok', '1')];
    expect(countTasks(stages, makePlan(false))).toEqual({ done: 1, total: 1, unlinkedStageCount: 0 });
  });

  it('counts stages only when there is no plan', () => {
    const stages = [makeStage('st-1', 'ok', '1'), makeStage('st-2', 'running', null)];
    expect(countTasks(stages, null)).toEqual({ done: 0, total: 0, unlinkedStageCount: 2 });
  });
});

describe('computeSessionTotals', () => {
  it('reports plan-based task counts', () => {
    const totals = computeSessionTotals(undefined, [makeStage('st-1', 'ok', '2')], makePlan(false, false));
    expect(totals.tasksDone).toBe(1);
    expect(totals.tasksTotal).toBe(2);
  });
});
