import { describe, expect, it } from 'vitest';
import type { CoordinatorTurn } from '../../shared/types.js';
import {
  durationBetween,
  emptyUsage,
  parseTokenTotal,
  sumUsage,
  summarizeCoordinatorTurns,
} from '../../web/panel/usage.js';

describe('parseTokenTotal', () => {
  it('sums every labelled count in an agy tokens line', () => {
    expect(
      parseTokenTotal('tokens: in 160659, cache_read 1200605, out 28704, thinking 6884'),
    ).toBe(160659 + 1200605 + 28704 + 6884);
  });

  it('sums several model entries and ignores price text', () => {
    expect(
      parseTokenTotal(
        'tokens glm-5.3: in 10, cache_read 20, cache_write 30, out 40, reasoning 5, est $0.0123 · tokens other: in 1, out 2',
      ),
    ).toBe(10 + 20 + 30 + 40 + 5 + 1 + 2);
  });

  it('returns null for empty or unrelated text', () => {
    expect(parseTokenTotal(null)).toBeNull();
    expect(parseTokenTotal('')).toBeNull();
    expect(parseTokenTotal('WARNING: token counts unreadable')).toBeNull();
  });
});

describe('durationBetween', () => {
  it('returns the difference in ms', () => {
    expect(durationBetween('2026-11-27T14:00:00.000Z', '2026-11-27T14:01:23.000Z')).toBe(83_000);
  });

  it('returns null for missing, invalid or negative ranges', () => {
    expect(durationBetween(null, '2026-11-27T14:00:00.000Z')).toBeNull();
    expect(durationBetween('2026-11-27T14:00:00.000Z', null)).toBeNull();
    expect(durationBetween('nope', '2026-11-27T14:00:00.000Z')).toBeNull();
    expect(durationBetween('2026-11-27T14:01:00.000Z', '2026-11-27T14:00:00.000Z')).toBeNull();
  });
});

describe('sumUsage', () => {
  it('sums present values and keeps null when nothing is known', () => {
    expect(
      sumUsage([
        { durationMs: 1000, tokens: null, costUsd: 0.1 },
        { durationMs: 2000, tokens: null, costUsd: null },
      ]),
    ).toEqual({ durationMs: 3000, tokens: null, costUsd: 0.1 });
    expect(sumUsage([])).toEqual(emptyUsage());
  });
});

describe('summarizeCoordinatorTurns', () => {
  const turn = (startedAt: string, endedAt: string | null, tokens: number | null, costUsd: number | null): CoordinatorTurn => ({
    startedAt,
    endedAt,
    tokens,
    costUsd,
  });

  it('assigns each turn to the prompt segment that started it', () => {
    const result = summarizeCoordinatorTurns(
      [
        turn('2026-11-27T14:00:00.000Z', '2026-11-27T14:00:30.000Z', 100, 0.1),
        turn('2026-11-27T14:05:00.000Z', '2026-11-27T14:05:10.000Z', 50, 0.05),
        turn('2026-11-27T14:06:00.000Z', null, null, 0.02),
      ],
      ['2026-11-27T14:00:00.000Z', '2026-11-27T14:05:00.000Z'],
    );

    expect(result).toEqual([
      { durationMs: 30_000, tokens: 100, costUsd: 0.1 },
      { durationMs: 10_000, tokens: 50, costUsd: 0.05 + 0.02 },
    ]);
  });

  it('puts turns that start before the first segment into the first segment', () => {
    const result = summarizeCoordinatorTurns(
      [turn('2026-11-27T13:59:00.000Z', '2026-11-27T13:59:05.000Z', 7, null)],
      ['2026-11-27T14:00:00.000Z'],
    );
    expect(result).toEqual([{ durationMs: 5000, tokens: 7, costUsd: null }]);
  });

  it('returns nothing without segments', () => {
    expect(summarizeCoordinatorTurns([turn('2026-11-27T14:00:00.000Z', null, null, null)], [])).toEqual([]);
  });
});
