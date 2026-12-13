import type { ActiveCoordinator, Backend, Subscription, Team } from './types.js';
import { isActiveCoordinator } from './types.js';

export const CODE_MODE_ENV = 'CLAUDE_CODE_EXPERIMENTAL_CODE_MODE';

const SECRET_ENV_KEY_PATTERN = /TOKEN|KEY|SECRET|PASSWORD/i;

export function isSubscriptionId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64 && !/[^a-z0-9-]/.test(value);
}

export function isCoordinatorSubscription(s: Subscription): s is Subscription & { backend: ActiveCoordinator } {
  return isActiveCoordinator(s.backend);
}

export function defaultSubscriptionFor(subs: Subscription[], backend: Backend): Subscription | null {
  const enabled = subs.filter((s) => s.backend === backend && s.enabled);
  return enabled.find((s) => s.isDefault) ?? enabled[0] ?? null;
}

export function resolveCoordinatorSubscription(
  subs: Subscription[],
  coordinator: Team['coordinator'],
): Subscription | null {
  if (coordinator.subscriptionId !== undefined) {
    return subs.find((s) => s.id === coordinator.subscriptionId) ?? null;
  }
  return subs.find((s) => s.id === coordinator.backend && s.backend === coordinator.backend) ?? null;
}

export function allowedModels<T extends { alias: string }>(sub: Subscription, models: T[]): T[] {
  const allowed = sub.models;
  return allowed === null ? models : models.filter((m) => allowed.includes(m.alias));
}

export function isSecretEnvKey(key: string): boolean {
  return SECRET_ENV_KEY_PATTERN.test(key);
}
