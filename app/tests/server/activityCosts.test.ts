import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildActivity } from '../../server/activity/activity.js';
import { parseStage } from '../../server/impl/stageParser.js';
import type { LoggedEvent, RoundView, StageView, Team } from '../../shared/types.js';

const team: Team = {
  coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto' },
  implementers: [],
};

function round(values: Partial<RoundView>): RoundView {
  return {
    n: 1, backend: 'opencode', model: 'model',
    effort: { requested: 'high', applied: 'high', limit: 'high', clamped: false },
    overLimit: false, score: null, status: 'failed', costUsd: null, tokens: null,
    startedAt: null, endedAt: null, fallbacks: [],
    ...values,
  };
}

function stage(id: string, ...rounds: RoundView[]): StageView {
  return { id, repo: '/tmp/repo', title: id, task: null, rounds, skipped: [], status: 'discarded', reason: null, files: [] };
}

function usage(seq: number, amount: number, currency: string): LoggedEvent {
  return {
    seq, at: '2026-11-29T10:00:00Z', dir: 'in', kind: 'session/update',
    payload: { method: 'session/update', params: { update: { sessionUpdate: 'usage_update', cost: { amount, currency } } } },
  };
}

describe('activity costs', () => {
  it('keeps coordinator reported USD separate from estimates, and includes unpublished execution', () => {
    const rows = stage('unpublished',
      round({ backend: 'claude', costBasis: 'api_equivalent_not_billed', costUsd: 4 }),
      round({ n: 2, backend: 'opencode', costBasis: 'estimate_go_cap', costUsd: 1, status: 'quota', sessionId: 'separate-bases' }),
      round({ n: 3, backend: 'opencode', costBasis: 'estimate_deepseek_peak', costUsd: 0.25, costLowerBound: true, status: 'foreign', sessionId: 'separate-bases' }),
      round({ backend: 'agy', tokens: 'in 10, out 20' }),
    );
    const { actors, cost, timeline } = buildActivity([usage(1, 3, 'USD'), usage(2, 90, 'EUR')], [rows], [], {
      ...team, implementers: [{ backend: 'claude', maxEffort: 'high' }],
    }, null);

    expect(cost.map(({ backend, basis, costUsd, tokens, rounds }) => [backend, basis, costUsd, tokens, rounds])).toEqual([
      ['claude', 'coordinator_reported', 3, null, 0],
      ['claude', 'api_equivalent_not_billed', 4, null, 1],
      ['opencode', 'estimate_go_cap', 1, null, 1],
      ['opencode', 'estimate_deepseek_peak', 0.25, null, 1],
      ['agy', null, null, 'in 10, out 20', 1],
    ]);
    expect(cost.find(({ basis }) => basis === 'estimate_deepseek_peak')?.lowerBound).toBe(true);
    expect(actors.find(({ actor }) => actor === 'opencode')?.costUsd).toBeNull();
    expect(timeline.find(({ actor, kind }) => actor === 'claude' && kind === 'round')?.detail).toContain('API equivalent, not billed');
    expect(timeline.find(({ detail }) => detail?.includes('DeepSeek peak estimate'))?.detail).toContain('≥ $0.25');
  });

  it('uses the latest cumulative amount in chronological order and retains the last priced observation', () => {
    const go = { sessionId: 'resumed', costBasis: 'estimate_go_cap' } as const;
    const stages = [
      stage('late', round({ ...go, startedAt: '2026-11-29T10:10:00Z' })),
      stage('middle', round({ ...go, startedAt: '2026-11-29T10:02:00Z', costUsd: 2 })),
      stage('early',
        round({ ...go, startedAt: '2026-11-29T10:01:00Z', costUsd: 1 }),
        round({ ...go, n: 2, sessionId: 'different', costUsd: 3 }),
        round({ ...go, n: 3, startedAt: '2026-11-29T10:12:00Z', costBasis: null, tokens: 'in 20' }),
        round({ ...go, n: 4, backend: 'deepseek', costBasis: 'estimate_deepseek_peak', costUsd: 5, costLowerBound: true }),
        round({ ...go, n: 5, backend: 'deepseek', costBasis: 'estimate_deepseek_peak', costUsd: 4 }),
        round({ ...go, n: 6, backend: 'claude', costBasis: 'api_equivalent_not_billed', costUsd: 7 }),
        round({ ...go, n: 7, backend: 'claude', costBasis: 'api_equivalent_not_billed', costUsd: 8 }),
      ),
    ];
    const { cost } = buildActivity([], stages, [], team, null);

    expect(cost).toEqual(expect.arrayContaining([
      expect.objectContaining({ backend: 'opencode', basis: 'estimate_go_cap', costUsd: 5, lowerBound: true, rounds: 4 }),
      expect.objectContaining({ backend: 'opencode', basis: null, costUsd: null, tokens: 'in 20', rounds: 1 }),
      expect.objectContaining({ backend: 'deepseek', basis: 'estimate_deepseek_peak', costUsd: 4, lowerBound: false }),
      expect.objectContaining({ backend: 'claude', basis: 'api_equivalent_not_billed', costUsd: 8, lowerBound: false }),
    ]));
  });

  it('preserves the declared basis when a stage reports an unavailable amount', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'app2-activity-costs-'));
    try {
      const roundDir = path.join(dir, 'round-1');
      await mkdir(roundDir);
      await writeFile(path.join(roundDir, 'summary.json'), JSON.stringify({
        backend: 'opencode', round: 1, status: 'failed',
        cost: { est_go_usage_usd: null, est_go_usage_complete: false, tokens: 'in 10' },
      }));
      const parsed = await parseStage(dir);
      expect(parsed.rounds[0]).toMatchObject({ costUsd: null, costBasis: 'estimate_go_cap', tokens: 'in 10' });
      expect(buildActivity([], [parsed], [], team, null).cost[0]).toMatchObject({
        backend: 'opencode', basis: 'estimate_go_cap', costUsd: null, lowerBound: true, tokens: 'in 10',
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
