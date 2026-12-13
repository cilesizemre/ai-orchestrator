import { describe, expect, it } from 'vitest';
import {
  allowedModels,
  defaultSubscriptionFor,
  isCoordinatorSubscription,
  isSecretEnvKey,
  resolveCoordinatorSubscription,
} from '../../shared/subscriptions.js';
import type { Subscription, Team } from '../../shared/types.js';

function subscription(overrides: Partial<Subscription> & Pick<Subscription, 'id'>): Subscription {
  return {
    name: overrides.id,
    backend: 'claude',
    enabled: true,
    isDefault: false,
    configDir: null,
    preLaunchCommand: null,
    env: {},
    models: null,
    showQuota: true,
    ...overrides,
  };
}

function coordinator(overrides: Partial<Team['coordinator']> = {}): Team['coordinator'] {
  return { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto', ...overrides };
}

describe('resolveCoordinatorSubscription', () => {
  const subs = [
    subscription({ id: 'claude', isDefault: false }),
    subscription({ id: 'claude-work', isDefault: true }),
    subscription({ id: 'claude-off', enabled: false }),
    subscription({ id: 'agy', backend: 'agy', isDefault: true }),
  ];

  it('returns a disabled subscription by id', () => {
    expect(resolveCoordinatorSubscription(subs, coordinator({ subscriptionId: 'claude-off' }))?.id).toBe('claude-off');
  });

  it('maps a team without an id to the subscription whose id is the backend', () => {
    expect(resolveCoordinatorSubscription(subs, coordinator())?.id).toBe('claude');
    expect(resolveCoordinatorSubscription(subs, coordinator({ backend: 'agy' }))?.id).toBe('agy');
  });

  it('returns null when the legacy subscription was deleted, even with a backend default', () => {
    const withoutLegacy = subs.filter((s) => s.id !== 'claude');
    expect(resolveCoordinatorSubscription(withoutLegacy, coordinator())).toBeNull();
  });

  it('maps a team without an id to a disabled legacy subscription', () => {
    const disabledLegacy = subs.map((s) => (s.id === 'claude' ? { ...s, enabled: false } : s));
    expect(resolveCoordinatorSubscription(disabledLegacy, coordinator())?.id).toBe('claude');
  });

  it('returns null for an unknown id', () => {
    expect(resolveCoordinatorSubscription(subs, coordinator({ subscriptionId: 'gone' }))).toBeNull();
  });
});

describe('defaultSubscriptionFor', () => {
  it('prefers the enabled default, then the first enabled one', () => {
    const subs = [
      subscription({ id: 'a', enabled: false, isDefault: true }),
      subscription({ id: 'b' }),
      subscription({ id: 'c', isDefault: true }),
    ];
    expect(defaultSubscriptionFor(subs, 'claude')?.id).toBe('c');
    expect(defaultSubscriptionFor(subs.slice(0, 2), 'claude')?.id).toBe('b');
    expect(defaultSubscriptionFor(subs, 'agy')).toBeNull();
  });
});

describe('subscription helpers', () => {
  it('filters models by the subscription list', () => {
    const models = [{ alias: 'opus' }, { alias: 'sonnet' }];
    expect(allowedModels(subscription({ id: 'a' }), models)).toEqual(models);
    expect(allowedModels(subscription({ id: 'a', models: ['sonnet'] }), models)).toEqual([{ alias: 'sonnet' }]);
  });

  it('knows coordinator backends and secret env keys', () => {
    expect(isCoordinatorSubscription(subscription({ id: 'a', backend: 'agy' }))).toBe(true);
    expect(isCoordinatorSubscription(subscription({ id: 'codex-work', backend: 'codex' }))).toBe(true);
    expect(isCoordinatorSubscription(subscription({ id: 'a', backend: 'opencode' }))).toBe(false);
    expect(isSecretEnvKey('API_TOKEN')).toBe(true);
    expect(isSecretEnvKey('openai_key')).toBe(true);
    expect(isSecretEnvKey('FOO')).toBe(false);
  });
});
