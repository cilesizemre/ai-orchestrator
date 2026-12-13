export interface RepoStageStatus {
  stage_id: string;
  final_status: string | null;
  reason: string | null;
  updated_at: string | null;
  running: boolean;
  workspace_kept: boolean;
  workspace_state: string | null;
  unfinished_publish: boolean;
  next_action: string;
}

export interface RepoStage extends RepoStageStatus {
  size_kb: number;
}

export interface RepoStagesResponse {
  schema: 1;
  repo: string;
  count: number;
  total_kb: number;
  stages: RepoStage[];
}

export interface RepoLock {
  held: boolean | null;
  stale: boolean | null;
  owner: { pid: number; command: string | null; stage: string | null; host: string | null } | null;
}

export interface RepoStatusResponse {
  schema: 1;
  repo: string;
  lock: RepoLock;
  stages: RepoStageStatus[];
}

export interface PrunePreview {
  candidates: { stage_id: string; size: string }[];
  total: string;
  bytes: number;
  token: string;
}

export interface PruneOutput {
  stdout: string;
  stderr: string;
}

export function isPruneDays(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 3650;
}
