import type { ActivityCostBasis } from './types.js';

export const COST_BASIS_LABEL: Record<ActivityCostBasis, string> = {
  coordinator_reported: 'Coordinator reported',
  estimate_go_cap: 'Go cap estimate',
  estimate_deepseek_peak: 'DeepSeek peak estimate',
  api_equivalent_not_billed: 'API equivalent, not billed',
};
