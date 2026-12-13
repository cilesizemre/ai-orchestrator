import { isSubscriptionId } from './subscriptions.js';
import { BACKENDS, type Backend, type Effort, type Subscription, type Team } from './types.js';

export const IMPLEMENTER_ROUTES_ENV = 'AI_IMPL_ROUTES_JSON';
export const IMPLEMENTER_ROUTE_SCHEMA = 1;

export interface ImplementerRoute {
  backend: Backend;
  subscriptionId: string | null;
  maxEffort: Effort | null;
  allowFixed: boolean;
}

export interface ImplementerRoutePayload {
  schema: typeof IMPLEMENTER_ROUTE_SCHEMA;
  routes: ImplementerRoute[];
}

type RouteIdentity = Pick<ImplementerRoute, 'backend'> & { subscriptionId?: string | null };

type RouteErrorReason = 'list' | 'entry' | 'maxEffort' | 'allowFixed' | 'subscriptionId' | 'duplicate'
  | 'payload' | 'missingSubscription' | 'disabledSubscription' | 'wrongBackend' | 'unsupportedSubscription';

export class ImplementerRouteError extends Error {
  constructor(readonly reason: RouteErrorReason, message: string) {
    super(message);
    this.name = 'ImplementerRouteError';
  }
}

const VALID_BACKENDS = new Set<string>(BACKENDS);
const VALID_EFFORTS = new Set<string>(['low', 'medium', 'high', 'xhigh', 'max']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBackend(value: unknown): value is Backend {
  return typeof value === 'string' && VALID_BACKENDS.has(value);
}

function isEffort(value: unknown): value is Effort {
  return typeof value === 'string' && VALID_EFFORTS.has(value);
}

export function supportsNamedImplementerSubscription(backend: Backend, subscriptionId: string): boolean {
  return backend !== 'agy' || subscriptionId === 'agy';
}

export function supportsImplementerRouteCli(result: { code: number | string; stdout: string }): boolean {
  if (result.code !== 0) return false;
  try {
    const value: unknown = JSON.parse(result.stdout);
    return isRecord(value) && value.schema === 1 && value.implementerRoutes === 1;
  } catch {
    return false;
  }
}

export function implementerRouteKey({ backend, subscriptionId }: RouteIdentity): string {
  return subscriptionId == null ? backend : `${backend}@${subscriptionId}`;
}

export function effectiveImplementerLimit(
  route: RouteIdentity,
  recordedLimit: Effort | null | undefined,
  team?: Team | null,
): Effort | null {
  if (route.subscriptionId != null && recordedLimit !== undefined) return recordedLimit;
  const member = team?.implementers.find((entry) =>
    entry.backend === route.backend && (entry.subscriptionId ?? null) === (route.subscriptionId ?? null),
  );
  return member ? member.maxEffort : recordedLimit ?? null;
}

function assertDistinctRoutes(routes: readonly RouteIdentity[]): void {
  const byBackend = new Map<Backend, Set<string | null>>();
  for (const route of routes) {
    const id = route.subscriptionId ?? null;
    const accounts = byBackend.get(route.backend) ?? new Set<string | null>();
    if (accounts.has(id)) {
      throw new ImplementerRouteError('duplicate', `Implementer ${implementerRouteKey(route)} is listed twice`);
    }
    if (accounts.size > 0 && (id === null || accounts.has(null))) {
      throw new ImplementerRouteError('duplicate', `Choose either the default route or named ${route.backend} accounts`);
    }
    accounts.add(id);
    byBackend.set(route.backend, accounts);
  }
}

export function parseTeamImplementers(value: unknown): Team['implementers'] {
  if (!Array.isArray(value)) {
    throw new ImplementerRouteError('list', 'Invalid implementer list');
  }
  const implementers = value.map((item): Team['implementers'][number] => {
    if (!isRecord(item) || !isBackend(item.backend)) {
      throw new ImplementerRouteError('entry', 'Invalid implementer entry');
    }
    const { backend, subscriptionId, maxEffort, allowFixed } = item;
    if (maxEffort !== null && !isEffort(maxEffort)) {
      throw new ImplementerRouteError('maxEffort', 'Invalid implementer maxEffort');
    }
    if (allowFixed !== undefined && typeof allowFixed !== 'boolean') {
      throw new ImplementerRouteError('allowFixed', 'Invalid implementer allowFixed');
    }
    if (subscriptionId !== undefined && !isSubscriptionId(subscriptionId)) {
      throw new ImplementerRouteError('subscriptionId', 'Invalid implementer subscriptionId');
    }
    return {
      backend,
      maxEffort,
      ...(subscriptionId !== undefined ? { subscriptionId } : {}),
      ...(maxEffort !== null && allowFixed ? { allowFixed: true } : {}),
    };
  });
  assertDistinctRoutes(implementers);
  return implementers;
}

export function parseImplementerRoutePayload(value: unknown): ImplementerRoutePayload {
  if (!isRecord(value) || Object.keys(value).length !== 2
    || value.schema !== IMPLEMENTER_ROUTE_SCHEMA || !Array.isArray(value.routes)) {
    throw new ImplementerRouteError('payload', 'Invalid implementer route payload');
  }
  const routes = value.routes.map((route): ImplementerRoute => {
    if (!isRecord(route) || Object.keys(route).length !== 4
      || !isBackend(route.backend) || (route.subscriptionId !== null && !isSubscriptionId(route.subscriptionId))
      || (route.maxEffort !== null && !isEffort(route.maxEffort)) || typeof route.allowFixed !== 'boolean'
      || (route.allowFixed && route.maxEffort === null)) {
      throw new ImplementerRouteError('entry', 'Invalid implementer route entry');
    }
    const { backend, subscriptionId, maxEffort, allowFixed } = route;
    return { backend, subscriptionId, maxEffort, allowFixed };
  });
  assertDistinctRoutes(routes);
  return { schema: IMPLEMENTER_ROUTE_SCHEMA, routes };
}

export function resolveImplementerRoutes(
  implementers: readonly Team['implementers'][number][],
  subscriptions: readonly Subscription[],
): ImplementerRoute[] {
  const byId = new Map(subscriptions.map((sub) => [sub.id, sub]));
  return parseTeamImplementers(implementers).map(({ backend, subscriptionId, maxEffort, allowFixed }) => {
    if (subscriptionId !== undefined) {
      const subscription = byId.get(subscriptionId);
      if (!subscription) {
        throw new ImplementerRouteError('missingSubscription', `Implementer subscription "${subscriptionId}" is missing`);
      }
      if (subscription.backend !== backend) {
        throw new ImplementerRouteError('wrongBackend', `Implementer subscription "${subscriptionId}" does not use ${backend}`);
      }
      if (!subscription.enabled) {
        throw new ImplementerRouteError('disabledSubscription', `Implementer subscription "${subscriptionId}" is disabled`);
      }
      if (!supportsNamedImplementerSubscription(backend, subscriptionId)) {
        throw new ImplementerRouteError('unsupportedSubscription', 'Antigravity uses its current login. Select the agy subscription.');
      }
    }
    return { backend, subscriptionId: subscriptionId ?? null, maxEffort, allowFixed: allowFixed ?? false };
  });
}

export function serializeImplementerRoutes(routes: readonly ImplementerRoute[]): string {
  const payload = {
    schema: IMPLEMENTER_ROUTE_SCHEMA,
    routes: routes.map(({ backend, subscriptionId, maxEffort, allowFixed }) => ({
      backend, subscriptionId, maxEffort, allowFixed,
    })),
  };
  return JSON.stringify(parseImplementerRoutePayload(payload));
}
