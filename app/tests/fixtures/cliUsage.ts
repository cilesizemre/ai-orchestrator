import type { CliUsageReport } from '../../shared/cliUsage.js';
import type { RepoInfo } from '../../shared/types.js';

export const usageSince = '2026-02-25';
export const usageRepo: RepoInfo = {
  path: '/fixture/Repos & Tools',
  name: 'Repos & Tools',
  branch: 'main',
  dirty: 0,
  root: '/fixture',
};

const go = { basis: 'estimate_go_cap', usd: 0.3, complete: false } as const;
const peak = { basis: 'estimate_deepseek_peak', usd: 0.4, complete: true } as const;
const equivalent = { basis: 'api_equivalent_not_billed', usd: 1.5, complete: true } as const;

export const cliUsageFixture: CliUsageReport = {
  schema: 1,
  repo: null,
  since: usageSince,
  backends: [
    {
      backend: 'agy',
      rounds: 1,
      tokens: { in: 7, out: 3, thinking: 2 },
      models: [{ model: 'gemini-x', rounds: 1, tokens: { in: 7, out: 3, thinking: 2 } }],
      cost: null,
    },
    {
      backend: 'claude',
      rounds: 1,
      tokens: { in: 40, out: 8 },
      models: [{ model: 'claude-opus', rounds: 1, tokens: { in: 40, out: 8 } }],
      cost: { subscription_equivalent_usd: equivalent },
    },
    {
      backend: 'deepseek',
      rounds: 1,
      tokens: { in: 1000, cache_read: 200, out: 100 },
      models: [{ model: 'deepseek-v4-pro', rounds: 1, tokens: { in: 1000, cache_read: 200, out: 100 } }],
      cost: { estimated_cost_usd: peak },
    },
    {
      backend: 'opencode',
      rounds: 3,
      tokens: { in: 360, cache_read: 35, out: 72, reasoning: 15 },
      models: [
        { model: 'opencode-go/glm', rounds: 3, tokens: { in: 350, out: 70 } },
        { model: 'opencode-go/x', rounds: 1, tokens: { in: 10, out: 2 } },
      ],
      cost: { estimated_cost_usd: go },
    },
  ],
  totals: [equivalent, peak, go],
};
