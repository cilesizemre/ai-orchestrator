import { describe, expect, it } from 'vitest';
import type { Activity, ActivityFileChange, PlanView, StageView } from '../../shared/types.js';
import { computeSessionTotals, countTasks } from '../../web/panel/sessionTotals.js';

function file(stageId: string, path: string, changedAt: string, added: number, removed: number, applied = true): ActivityFileChange {
  return { path, stageId, changedAt, added, removed, applied, round: 1, actor: 'codex', actorLabel: 'codex', status: 'modified' };
}

function stage(id: string, task: string | null, fields: Partial<StageView> = {}): StageView {
  return { id, repo: '/tmp/repo', title: id, task, rounds: [], skipped: [], status: 'ok', reason: null, files: [], ...fields };
}

describe('session accounting', () => {
  it('counts each applied path and takes stats from its newest applied record', () => {
    const activity: Activity = {
      actors: [], timeline: [], cost: [], coordinatorTurns: [], warnings: [], subagents: [], stages: [], plan: null,
      files: [
        file('st-new', 'same.ts', '2026-11-29T11:03:00+01:00', 7, 1),
        file('st-old', 'same.ts', '2026-11-29T10:02:00Z', 2, 4),
        file('st-held', 'same.ts', '2026-11-29T10:04:00Z', 12, 3, false),
        file('st-discarded', 'unused.ts', '2026-11-29T10:04:00Z', 11, 2, false),
        file('st-old', 'other.ts', '2026-11-29T10:02:00Z', 1, 2),
      ],
    };
    expect(computeSessionTotals(activity, [], null)).toMatchObject({ fileCount: 2, added: 8, removed: 3 });
  });

  it('requires an applied stage for linked plan tasks and preserves a manually finished unlinked task', () => {
    const plan: PlanView = {
      tasks: ['kept', 'manual', 'published', 'legacy'].map((id) => ({ id, title: id, done: true })), updatedAt: null,
    };
    const stages = [
      stage('st-kept', 'kept', { published: false, workspaceKept: true }),
      stage('st-published', 'published', { published: true }),
      stage('st-legacy', 'legacy'),
      stage('st-unplanned', null, { published: false }),
    ];
    expect(countTasks(stages, plan)).toEqual({ done: 3, total: 4, unlinkedStageCount: 1 });
  });
});
