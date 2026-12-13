import type { CostBasis } from './types.js';

export interface CliUsageAmount {
  basis: CostBasis;
  usd: number;
  complete: boolean;
}

type CliUsageBackendCost =
  | { estimated_cost_usd: CliUsageAmount }
  | { subscription_equivalent_usd: CliUsageAmount };

interface CliUsageCounts {
  rounds: number;
  tokens: Record<string, number>;
}

interface CliUsageModel extends CliUsageCounts {
  model: string;
}

export interface CliUsageBackend extends CliUsageCounts {
  backend: string;
  tokens_complete?: boolean;
  models: CliUsageModel[];
  cost: CliUsageBackendCost | null;
}

export interface CliUsageReport {
  schema: 1;
  repo: string | null;
  since: string;
  backends: CliUsageBackend[];
  totals: CliUsageAmount[];
}
