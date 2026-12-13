import { STAGE_STATUSES, type StageStatus, type StageView } from '../../shared/types.js';

const FINAL_STAGE_STATUSES: ReadonlySet<StageStatus> = new Set(STAGE_STATUSES.filter((status) => status !== 'running'));

export function finalStageKey(stage: Pick<StageView, 'id' | 'rounds' | 'status'>): string | null {
  return FINAL_STAGE_STATUSES.has(stage.status)
    ? `${stage.id}:${stage.rounds.at(-1)?.n ?? 0}:${stage.status}`
    : null;
}
