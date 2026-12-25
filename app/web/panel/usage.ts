import { CUMULATIVE_BACKENDS, isLater, type CostObservation } from '../../server/activity/implementerCosts.js';
import type { CoordinatorTurn } from '../../shared/types.js';

export interface UsageSummary {
  durationMs: number | null;
  tokens: number | null;
  costUsd: number | null;
}

export function emptyUsage(): UsageSummary {
  return { durationMs: null, tokens: null, costUsd: null };
}

const TOKEN_COUNT_RE = /\b(?:in|cache_read|cache_write|out|reasoning|thinking) (\d+)/g;

export function parseTokenTotal(text: string | null): number | null {
  if (!text) {
    return null;
  }
  let total = 0;
  let found = false;
  for (const match of text.matchAll(TOKEN_COUNT_RE)) {
    total += Number(match[1]);
    found = true;
  }
  return found ? total : null;
}

export function durationBetween(startedAt: string | null, endedAt: string | null): number | null {
  if (!startedAt || !endedAt) {
    return null;
  }
  const start = Date.parse(startedAt);
  const end = Date.parse(endedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    return null;
  }
  return end - start;
}

function backendSessionKey({ round }: CostObservation): string | null {
  return CUMULATIVE_BACKENDS.has(round.backend) && round.sessionId ? `${round.backend}:${round.sessionId}` : null;
}

export function latestRoundPerSession(observations: CostObservation[]): CostObservation[] {
  const latestBySession = new Map<string, CostObservation>();
  const standalone: CostObservation[] = [];
  for (const observation of observations) {
    const key = backendSessionKey(observation);
    if (key === null) {
      standalone.push(observation);
      continue;
    }
    const previous = latestBySession.get(key);
    if (!previous || isLater(observation, previous)) latestBySession.set(key, observation);
  }
  return [...standalone, ...latestBySession.values()];
}

export function sumRoundTokens(observations: CostObservation[]): number | null {
  const counted = observations.filter(({ round }) => parseTokenTotal(round.tokens) !== null);
  return sumNullable(latestRoundPerSession(counted).map(({ round }) => parseTokenTotal(round.tokens)));
}

function sumNullable(values: Array<number | null>): number | null {
  const present = values.filter((value): value is number => value !== null);
  return present.length > 0 ? present.reduce((sum, value) => sum + value, 0) : null;
}

export function sumUsage(parts: UsageSummary[]): UsageSummary {
  return {
    durationMs: sumNullable(parts.map((part) => part.durationMs)),
    tokens: sumNullable(parts.map((part) => part.tokens)),
    costUsd: sumNullable(parts.map((part) => part.costUsd)),
  };
}

export function summarizeCoordinatorTurns(
  turns: CoordinatorTurn[],
  segmentStarts: string[],
): UsageSummary[] {
  const buckets: UsageSummary[][] = segmentStarts.map(() => []);
  if (buckets.length === 0) {
    return [];
  }
  const starts = segmentStarts.map((at) => Date.parse(at));
  for (const turn of turns) {
    const turnStart = Date.parse(turn.startedAt);
    let target = 0;
    if (Number.isFinite(turnStart)) {
      starts.forEach((start, index) => {
        if (Number.isFinite(start) && start <= turnStart) {
          target = index;
        }
      });
    }
    buckets[target]?.push({
      durationMs: durationBetween(turn.startedAt, turn.endedAt),
      tokens: turn.tokens,
      costUsd: turn.costUsd,
    });
  }
  return buckets.map(sumUsage);
}
