import type { Backend, CostBasis, CostLine, RoundView } from '../../shared/types.js';

export interface CostObservation {
  round: RoundView;
  stageId: string;
}

interface SessionCost {
  latest: CostObservation;
  latestPriced: CostObservation | null;
}

interface CostGroup {
  line: CostLine;
  tokens: string[];
  sessions: Map<string, SessionCost>;
}

export const CUMULATIVE_BACKENDS: ReadonlySet<Backend> = new Set<Backend>(['opencode', 'deepseek', 'claude']);

export function isLater(observation: CostObservation, previous: CostObservation): boolean {
  if (observation.stageId === previous.stageId && observation.round.n !== previous.round.n) {
    return observation.round.n > previous.round.n;
  }
  const currentTime = Date.parse(observation.round.startedAt ?? observation.round.endedAt ?? '');
  const previousTime = Date.parse(previous.round.startedAt ?? previous.round.endedAt ?? '');
  return !Number.isFinite(currentTime) || !Number.isFinite(previousTime) || currentTime >= previousTime;
}

function addCost(line: CostLine, round: RoundView, incomplete = false): void {
  if (round.costUsd !== null) {
    line.costUsd = (line.costUsd ?? 0) + round.costUsd;
  }
  line.lowerBound ||= incomplete || round.costLowerBound || round.costUsd === null;
}

export function summarizeImplementerCosts(backend: Backend, observations: CostObservation[]): CostLine[] {
  const groups = new Map<CostBasis | null, CostGroup>();
  for (const observation of observations) {
    const { round } = observation;
    const basis = round.costBasis ?? null;
    let group = groups.get(basis);
    if (!group) {
      group = {
        line: { backend, label: backend, basis, costUsd: null, lowerBound: false, tokens: null, rounds: 0 },
        tokens: [],
        sessions: new Map(),
      };
      groups.set(basis, group);
    }
    group.line.rounds += 1;
    if (round.tokens) group.tokens.push(round.tokens);

    if (!CUMULATIVE_BACKENDS.has(backend) || !round.sessionId || (basis === null && round.costUsd === null)) {
      addCost(group.line, round);
      continue;
    }
    const session = group.sessions.get(round.sessionId);
    if (!session) {
      group.sessions.set(round.sessionId, { latest: observation, latestPriced: round.costUsd === null ? null : observation });
    } else {
      if (isLater(observation, session.latest)) session.latest = observation;
      if (round.costUsd !== null && (!session.latestPriced || isLater(observation, session.latestPriced))) {
        session.latestPriced = observation;
      }
    }
  }

  return Array.from(groups.values(), ({ line, tokens, sessions }) => {
    for (const { latest, latestPriced } of sessions.values()) {
      addCost(line, (latestPriced ?? latest).round, latest.round.costUsd === null);
    }
    line.tokens = tokens.length > 0 ? tokens.join(' · ') : null;
    return line;
  });
}
