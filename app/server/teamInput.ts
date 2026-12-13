import { ImplementerRouteError, parseTeamImplementers } from '../shared/implementerRoutes.js';
import {
  isCoordinatorMode,
  isActiveCoordinator,
  isActiveBackend,
  type Effort,
  type Team,
} from '../shared/types.js';

const VALID_EFFORTS = new Set<Effort>(['low', 'medium', 'high', 'xhigh', 'max']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function parseSubscriptionRef(value: unknown): { subscriptionId?: string } | null {
  if (value === undefined) {
    return {};
  }
  return isNonEmptyString(value) ? { subscriptionId: value } : null;
}

export function parseTeam(value: unknown): Team | null {
  if (!isRecord(value) || !isRecord(value.coordinator) || !Array.isArray(value.implementers)) {
    return null;
  }
  const { backend, model, effort, mode } = value.coordinator;
  const coordinatorRef = parseSubscriptionRef(value.coordinator.subscriptionId);
  if (
    !coordinatorRef ||
    !isActiveCoordinator(backend) ||
    !isNonEmptyString(model) ||
    typeof effort !== 'string' ||
    !VALID_EFFORTS.has(effort as Effort)
  ) {
    return null;
  }
  const resolvedMode = mode === undefined ? 'auto' : mode;
  if (!isCoordinatorMode(resolvedMode)) {
    return null;
  }
  try {
    const implementers = parseTeamImplementers(value.implementers);
    if (implementers.some((entry) => !isActiveBackend(entry.backend))) return null;
    return {
      coordinator: {
        backend,
        model,
        effort: effort as Effort,
        mode: resolvedMode,
        ...coordinatorRef,
      },
      implementers,
    };
  } catch (err) {
    if (err instanceof ImplementerRouteError) return null;
    throw err;
  }
}
