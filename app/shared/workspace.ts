import type { StageView } from './types.js';

export type WorkspaceAction = 'show' | 'publish' | 'discard';

export interface WorkspaceResult {
  stage: StageView | null;
  error: string | null;
  command: {
    code: number | string;
    stdout: string;
    stderr: string;
  } | null;
  patch: { raw: string; incomplete: boolean } | null;
}

export function workspaceSelection(stage: StageView) {
  const latest = stage.rounds.at(-1);
  if (!latest || !stage.workspaceKept || stage.status === 'running') return null;
  return {
    round: latest.n,
    guard: JSON.stringify([
      stage.repo, stage.status, stage.updatedAt, stage.workspaceState, stage.disposition, stage.resolved,
      stage.nextAction, latest.startedAt, latest.endedAt, latest.status,
    ]),
    needsRecovery: stage.nextAction?.endsWith(' recover') ?? false,
  };
}
