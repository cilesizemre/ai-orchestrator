import { describe, expect, it } from 'vitest';
import { parseTeam } from '../../server/teamInput.js';
import {
  implementerRouteKey,
  parseImplementerRoutePayload,
  parseTeamImplementers,
  resolveImplementerRoutes,
  serializeImplementerRoutes,
  type ImplementerRoute,
} from '../../shared/implementerRoutes.js';
import { isSubscriptionId } from '../../shared/subscriptions.js';
import type { Subscription, Team } from '../../shared/types.js';

const legacy: Team['implementers'][number] = { backend: 'codex', maxEffort: null };
const work: Team['implementers'][number] = { backend: 'deepseek', subscriptionId: 'deepseek-work', maxEffort: 'high', allowFixed: true };
const personal: Team['implementers'][number] = { backend: 'deepseek', subscriptionId: 'deepseek-personal', maxEffort: 'medium' };
const coordinator = { backend: 'codex', model: 'sol', effort: 'high' };

function subscription(id: string, overrides: Partial<Subscription> = {}): Subscription {
  return {
    id,
    name: id,
    backend: 'deepseek',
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

describe('implementer routes', () => {
  it('preserves ordered same-provider accounts and a backend-only route across wire formats', () => {
    const implementers = [work, personal, legacy];
    expect(parseTeam({ coordinator, implementers })).toEqual({
      coordinator: { ...coordinator, mode: 'auto' },
      implementers,
    });
    const routes = resolveImplementerRoutes(implementers, [
      subscription('deepseek-work', { env: { TOKEN: 'fake-secret' } }),
      subscription('deepseek-personal', { isDefault: true }),
      subscription('codex-account', { backend: 'codex', isDefault: true }),
    ]);
    expect(routes.map(implementerRouteKey)).toEqual(['deepseek@deepseek-work', 'deepseek@deepseek-personal', 'codex']);
    const encoded = serializeImplementerRoutes(routes);
    expect(parseImplementerRoutePayload(JSON.parse(encoded))).toEqual({
      schema: 1,
      routes: [
        { ...work, allowFixed: true },
        { ...personal, allowFixed: false },
        { ...legacy, subscriptionId: null, allowFixed: false },
      ],
    });
    expect(encoded).not.toContain('fake-secret');
    expect(encoded).not.toContain('codex-account');
    expect(serializeImplementerRoutes([])).toBe('{"schema":1,"routes":[]}');
  });

  it('projects metadata out of route serialization and rejects malformed envelopes', () => {
    const route: ImplementerRoute = { backend: 'opencode', subscriptionId: null, maxEffort: null, allowFixed: false };
    const withMetadata = { ...route, env: { TOKEN: 'fake-secret' }, name: 'Personal' };
    expect(JSON.parse(serializeImplementerRoutes([withMetadata]))).toEqual({ schema: 1, routes: [route] });
    for (const payload of [
      { schema: 2, routes: [route] },
      { schema: 1, routes: [route], extra: null },
      { schema: 1, routes: [withMetadata] },
      { schema: 1, routes: [{ ...route, allowFixed: true }] },
      { schema: 1, routes: [{ ...route, subscriptionId: 'work\n' }] },
    ]) {
      expect(() => parseImplementerRoutePayload(payload)).toThrow();
    }
  });

  it('rejects duplicates and ambiguous mixes in either order', () => {
    const bareDeepSeek = { backend: 'deepseek', maxEffort: null };
    for (const chain of [
      [legacy, legacy],
      [work, { ...work, maxEffort: 'low' }],
      [bareDeepSeek, work],
      [work, bareDeepSeek],
    ]) {
      expect(() => parseTeamImplementers(chain)).toThrow();
      expect(parseTeam({ coordinator, implementers: chain })).toBeNull();
    }
  });

  it('checks named accounts while retaining bare routes through a settings change', () => {
    expect(() => resolveImplementerRoutes([work], [])).toThrow(/deepseek-work.*missing/);
    expect(() => resolveImplementerRoutes([work], [subscription('deepseek-work', { enabled: false })]))
      .toThrow(/deepseek-work.*disabled/);
    expect(() => resolveImplementerRoutes([work], [subscription('deepseek-work', { backend: 'opencode' })]))
      .toThrow(/deepseek-work.*does not use deepseek/);
    expect(resolveImplementerRoutes([legacy], [])).toEqual([{ ...legacy, subscriptionId: null, allowFixed: false }]);
  });

  it('validates subscription ID grammar and preserves legacy fixed-effort normalization', () => {
    for (const id of ['Work', 'work\n', 'work@deepseek', '', 'a'.repeat(65), null]) {
      expect(isSubscriptionId(id)).toBe(false);
      expect(() => parseTeamImplementers([{ ...work, subscriptionId: id }])).toThrow(/subscriptionId/);
    }
    expect(isSubscriptionId('work-1')).toBe(true);
    expect(parseTeamImplementers([{ ...legacy, allowFixed: true }])).toEqual([legacy]);
  });
});
