import type { Catalog } from '../../shared/catalog.js';
import { supportsNamedImplementerSubscription } from '../../shared/implementerRoutes.js';
import type { Backend, Subscription, Team } from '../../shared/types.js';
import { formatAccountRoute } from '../format.js';

type Implementer = Team['implementers'][number];

export function hasEnabledSubscription(subscriptions: Subscription[], backend: Backend): boolean {
  return subscriptions.some((sub) => sub.enabled && sub.backend === backend);
}

export function implementerSubscription(
  route: Pick<Implementer, 'backend' | 'subscriptionId'>,
  subscriptions: Subscription[],
): Subscription | undefined {
  return subscriptions.find((sub) => sub.id === route.subscriptionId && sub.backend === route.backend);
}

export function implementerLabel(route: Implementer, subscriptions: Subscription[]): string {
  if (!route.subscriptionId) return route.backend;
  const account = implementerSubscription(route, subscriptions);
  const label = formatAccountRoute(route.backend, route.subscriptionId, account?.name);
  const hasSameLabel = account && subscriptions.some((sub) =>
    sub.id !== account.id && sub.backend === route.backend && formatAccountRoute(route.backend, sub.id, sub.name) === label,
  );
  return hasSameLabel ? `${label} (${route.subscriptionId})` : label;
}

export function implementerModels(route: Implementer, subscriptions: Subscription[], catalog: Catalog) {
  const models = catalog.implementers[route.backend].models;
  if (!route.subscriptionId) return models;
  const account = implementerSubscription(route, subscriptions);
  if (!account) return [];
  const allowlist = account.models;
  return allowlist === null ? models : models.filter(({ alias, id }) => allowlist.includes(alias) || allowlist.includes(id));
}

export function namedImplementerProblem(
  route: Implementer,
  subscriptions: Subscription[],
): string | null {
  if (!route.subscriptionId) return null;
  const label = implementerLabel(route, subscriptions);
  const account = implementerSubscription(route, subscriptions);
  if (!supportsNamedImplementerSubscription(route.backend, route.subscriptionId)) {
    return `${label} cannot be selected as a named implementer. Choose the local Agy login.`;
  }
  if (!account) return `${label} is unavailable. Choose an existing ${route.backend} subscription.`;
  if (!account.enabled) return `${label} is disabled. Enable it in Subscriptions or choose another account.`;
  return null;
}

export function sessionProfileImplementerProblem(
  implementers: Team['implementers'] | undefined,
  subscriptions: Subscription[],
): string | null {
  const namedProblems = implementers?.flatMap((item) => namedImplementerProblem(item, subscriptions) ?? []);
  if (namedProblems?.length) return namedProblems.join(' ');
  const unavailable = implementers?.filter(({ backend, subscriptionId }) =>
    !subscriptionId && !hasEnabledSubscription(subscriptions, backend),
  );
  if (!unavailable?.length) return null;
  const backends = unavailable.map(({ backend }) => backend).join(', ');
  return `Saved implementers unavailable: ${backends}. Enable their subscriptions or edit the session profile.`;
}
