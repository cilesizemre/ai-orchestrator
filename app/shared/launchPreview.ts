import type { CoordinatorBackend, CoordinatorMode, Effort, Team } from './types.js';

export interface ProfileDefaults {
  coordinatorBackend: CoordinatorBackend;
  coordinator?: CoordinatorBackend;
  coordinatorSubscriptionId?: string;
  model?: string;
  effort?: Effort;
  mode?: CoordinatorMode;
  implementers?: Team['implementers'];
}

export interface LaunchPreview {
  command?: string;
  warnings: string[];
  routes: Array<{ backend: string; transport: string; subscriptionId?: string; accountName?: string }>;
}
