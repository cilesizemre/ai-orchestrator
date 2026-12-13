import { describe, expect, it } from 'vitest';
import type { Catalog } from '../../shared/catalog.js';
import type { Settings, Subscription, Team } from '../../shared/types.js';
import {
  applyProfileDefaults,
  defaultTeamFor,
  enabledCoordinatorSubscriptions,
  normalizeTeam,
  sessionProfileCoordinatorProblem,
  teamForRepo,
} from '../../web/newSession/teamSelection.js';

const CATALOG: Catalog = {
  coordinators: {
    claude: {
      defaultModel: 'opus',
      defaultEffort: 'high',
      defaultMode: 'auto',
      modes: [{ mode: 'auto', acpId: 'auto', label: 'Auto', description: '' }],
      models: [{ alias: 'opus', id: 'claude-opus-fixture', efforts: ['high'] }],
    },
    codex: {
      defaultModel: 'sol',
      defaultEffort: 'high',
      defaultMode: 'auto',
      modes: [
        { mode: 'auto', acpId: 'auto', label: 'Auto', description: '' },
        { mode: 'accept-edits', acpId: 'accept-edits', label: 'Accept edits', description: '' },
      ],
      models: [
        { alias: 'sol', id: 'gpt-6.2-sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
        { alias: 'astra', id: 'gpt-6.2-astra', efforts: ['low', 'medium', 'high'] },
      ],
    },
    agy: {
      defaultModel: 'neon',
      defaultEffort: 'high',
      defaultMode: 'default',
      modes: [{ mode: 'default', acpId: 'default', label: 'Default', description: '' }],
      models: [{ alias: 'neon', id: 'gemini-4-neon', efforts: ['low', 'medium', 'high'] }],
    },
  },
  implementers: {
    claude: { models: [] },
    opencode: { models: [] },
    agy: { models: [] },
    codex: { models: [] },
    deepseek: { models: [] },
  },
  scores: {},
};

function subscription(overrides: Partial<Subscription> & Pick<Subscription, 'id'>): Subscription {
  return {
    name: overrides.id,
    backend: 'codex',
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

const SUBS: Subscription[] = [
  subscription({ id: 'codex', name: 'Codex · Personal', isDefault: true }),
  subscription({ id: 'codex-work', name: 'Codex · Work', models: ['astra'] }),
  subscription({ id: 'codex-old', name: 'Codex · Old', enabled: false }),
  subscription({ id: 'agy', name: 'Antigravity', backend: 'agy', isDefault: true }),
  subscription({ id: 'opencode', name: 'OpenCode Go', backend: 'opencode', isDefault: true }),
  subscription({ id: 'deepseek', name: 'DeepSeek', backend: 'deepseek', isDefault: true, enabled: false }),
];

function team(coordinator: Partial<Team['coordinator']> = {}): Team {
  return {
    coordinator: { backend: 'codex', model: 'sol', effort: 'max', mode: 'accept-edits', ...coordinator },
    implementers: [
      { backend: 'deepseek', maxEffort: 'high', subscriptionId: 'deepseek' },
      { backend: 'codex', maxEffort: null },
    ],
  };
}

function settings(overrides: Partial<Settings> = {}): Settings {
  return {
    lastTeam: null,
    lastRepo: null,
    teamPickerFolded: false,
    theme: 'dark',
    permissionRules: [],
    leftPanelWidth: 240,
    rightPanelWidth: 320,
    sessionActionPrefs: {},
    doneGroupFolded: {},
    notifications: {
      enabled: true,
      when: 'inactive-session',
      sound: true,
      events: { permission: true, turnFinished: true, turnError: true, stageFinished: false, stageNeedsYou: true },
    },
    subscriptions: SUBS,
    lastTeamByRepo: {},
    sessionProfiles: {},
    ...overrides,
  };
}

describe('defaultTeamFor', () => {
  it('uses the Codex account as coordinator and implementer when it is the enabled provider', () => {
    const subs = [subscription({ id: 'codex-work', backend: 'codex', isDefault: true })];
    expect(defaultTeamFor(subs, CATALOG)).toEqual({
      coordinator: { backend: 'codex', model: 'sol', effort: 'high', mode: 'auto', subscriptionId: 'codex-work' },
      implementers: [{ backend: 'codex', maxEffort: null }],
    });
    expect(enabledCoordinatorSubscriptions(subs, CATALOG)).toEqual(subs);
  });
  it('uses the default codex subscription with catalog defaults', () => {
    expect(defaultTeamFor(SUBS, CATALOG)).toEqual({
      coordinator: { backend: 'codex', model: 'sol', effort: 'high', mode: 'auto', subscriptionId: 'codex' },
      implementers: [
        { backend: 'codex', maxEffort: null },
        { backend: 'opencode', maxEffort: null },
        { backend: 'agy', maxEffort: null },
      ],
    });
  });

  it('leaves out implementers without an enabled subscription', () => {
    const subs = SUBS.filter((s) => s.backend !== 'opencode');
    expect(defaultTeamFor(subs, CATALOG)?.implementers.map((i) => i.backend)).toEqual(['codex', 'agy']);
  });

  it('falls back to agy when no codex subscription is enabled', () => {
    const subs = SUBS.filter((s) => s.backend !== 'codex');
    expect(defaultTeamFor(subs, CATALOG)?.coordinator).toEqual({
      backend: 'agy',
      model: 'neon',
      effort: 'high',
      mode: 'default',
      subscriptionId: 'agy',
    });
  });

  it('returns null without an enabled coordinator subscription', () => {
    const subs = SUBS.map((s) => ({ ...s, enabled: s.backend === 'opencode' }));
    expect(defaultTeamFor(subs, CATALOG)).toBeNull();
  });
});

describe('normalizeTeam', () => {
  it('keeps a valid team and its implementers as they are', () => {
    const valid = team({ subscriptionId: 'codex' });
    expect(normalizeTeam(valid, SUBS, CATALOG)).toEqual(valid);
  });

  it('sets the id of the legacy subscription on a team without one', () => {
    expect(normalizeTeam(team(), SUBS, CATALOG)?.coordinator.subscriptionId).toBe('codex');
  });

  it('falls back to the backend default when the subscription was deleted', () => {
    const result = normalizeTeam(team({ subscriptionId: 'gone' }), SUBS, CATALOG);
    expect(result?.coordinator).toEqual({
      backend: 'codex',
      model: 'sol',
      effort: 'max',
      mode: 'accept-edits',
      subscriptionId: 'codex',
    });
    expect(result?.implementers).toEqual(team().implementers);
  });

  it('picks the backend default for a legacy team whose legacy subscription is gone', () => {
    const subs = SUBS.filter((s) => s.id !== 'codex');
    expect(normalizeTeam(team(), subs, CATALOG)?.coordinator).toEqual({
      backend: 'codex',
      model: 'astra',
      effort: 'high',
      mode: 'accept-edits',
      subscriptionId: 'codex-work',
    });
  });

  it('falls back to the backend default when the subscription is disabled', () => {
    expect(normalizeTeam(team({ subscriptionId: 'codex-old' }), SUBS, CATALOG)?.coordinator.subscriptionId).toBe(
      'codex',
    );
  });

  it('does not keep a subscription of another backend', () => {
    expect(normalizeTeam(team({ subscriptionId: 'agy' }), SUBS, CATALOG)?.coordinator.subscriptionId).toBe('codex');
  });

  it('moves a model outside the subscription models to the first allowed one and fits the effort', () => {
    expect(normalizeTeam(team({ subscriptionId: 'codex-work' }), SUBS, CATALOG)?.coordinator).toEqual({
      backend: 'codex',
      model: 'astra',
      effort: 'high',
      mode: 'accept-edits',
      subscriptionId: 'codex-work',
    });
  });

  it('switches to another coordinator backend when the team backend has no enabled subscription', () => {
    const subs = SUBS.filter((s) => s.backend !== 'codex');
    expect(normalizeTeam(team({ subscriptionId: 'codex' }), subs, CATALOG)?.coordinator).toEqual({
      backend: 'agy',
      model: 'neon',
      effort: 'high',
      mode: 'default',
      subscriptionId: 'agy',
    });
  });

  it('returns null without an enabled coordinator subscription', () => {
    const subs = SUBS.map((s) => (s.backend === 'codex' || s.backend === 'agy' ? { ...s, enabled: false } : s));
    expect(normalizeTeam(team({ subscriptionId: 'codex' }), subs, CATALOG)).toBeNull();
  });
});

describe('coordinator subscriptions without a coordinator model', () => {
  const deadEnd = subscription({ id: 'codex-haiku', name: 'Codex · Haiku', models: ['haiku'] });

  it('leaves them out of the enabled coordinator subscriptions', () => {
    expect(enabledCoordinatorSubscriptions([...SUBS, deadEnd], CATALOG).map((s) => s.id)).toEqual([
      'codex',
      'codex-work',
      'agy',
    ]);
  });

  it('moves a team on one to the backend default', () => {
    const result = normalizeTeam(team({ subscriptionId: 'codex-haiku' }), [...SUBS, deadEnd], CATALOG);
    expect(result?.coordinator.subscriptionId).toBe('codex');
  });

  it('skips a dead-end default for the first usable subscription of the backend', () => {
    const subs = [
      { ...deadEnd, isDefault: true },
      ...SUBS.map((s) => (s.id === 'codex' ? { ...s, isDefault: false } : s)),
    ];
    expect(defaultTeamFor(subs, CATALOG)?.coordinator.subscriptionId).toBe('codex');
    expect(normalizeTeam(team({ subscriptionId: 'gone' }), subs, CATALOG)?.coordinator.subscriptionId).toBe('codex');
  });

  it('finds no team when every coordinator subscription is a dead end', () => {
    const subs = [deadEnd, subscription({ id: 'agy-x', backend: 'agy', models: ['other'] })];
    expect(enabledCoordinatorSubscriptions(subs, CATALOG)).toEqual([]);
    expect(defaultTeamFor(subs, CATALOG)).toBeNull();
    expect(teamForRepo(settings({ subscriptions: subs, lastTeam: team() }), '/repo/a', CATALOG)).toBeNull();
  });
});

describe('teamForRepo', () => {
  const repoTeam = team({ subscriptionId: 'codex-work', model: 'astra', effort: 'medium' });
  const lastTeam = team({ subscriptionId: 'codex', model: 'sol', effort: 'low' });

  it('prefers the team saved for the repo', () => {
    const result = teamForRepo(settings({ lastTeam, lastTeamByRepo: { '/repo/a': repoTeam } }), '/repo/a', CATALOG);
    expect(result).toEqual(repoTeam);
  });

  it('falls back to lastTeam for another repo', () => {
    const result = teamForRepo(settings({ lastTeam, lastTeamByRepo: { '/repo/a': repoTeam } }), '/repo/b', CATALOG);
    expect(result).toEqual(lastTeam);
  });

  it('falls back to the default team when nothing is saved', () => {
    expect(teamForRepo(settings(), '/repo/a', CATALOG)).toEqual(defaultTeamFor(SUBS, CATALOG));
  });

  it('normalizes a saved team whose subscription was disabled', () => {
    const stale = team({ subscriptionId: 'codex-old' });
    expect(teamForRepo(settings({ lastTeam: stale }), '/repo/a', CATALOG)?.coordinator.subscriptionId).toBe('codex');
  });
});

describe('sessionProfileCoordinatorProblem', () => {
  const work = team({ subscriptionId: 'codex-work', model: 'astra', effort: 'medium' }).coordinator;

  it.each([
    [{}, null],
    [{ subscriptionId: 'removed' }, /subscription no longer exists/],
    [{ subscriptionId: 'codex-old' }, /Codex · Old.*disabled/],
    [{ subscriptionId: 'agy' }, /no longer matches the saved backend/],
    [{ model: 'sol' }, /Model.*sol.*unavailable/],
    [{ effort: 'max' }, /Effort.*max.*unavailable/],
    [{ mode: 'default' }, /Mode.*default.*unavailable/],
  ] as const)('validates the exact saved coordinator settings for %j', (overrides, expected) => {
    const problem = sessionProfileCoordinatorProblem({ ...work, ...overrides }, SUBS, CATALOG);
    if (expected === null) {
      expect(problem).toBeNull();
    } else {
      expect(problem).toMatch(expected);
    }
  });
});

describe('applyProfileDefaults', () => {
  it('applies only an explicit matching account and preserves named implementers in order', () => {
    const remembered = team({ subscriptionId: 'codex-work' });
    const implementers: Team['implementers'] = [
      { backend: 'codex', subscriptionId: 'codex', maxEffort: 'high' },
      { backend: 'codex', subscriptionId: 'codex-work', maxEffort: 'medium', allowFixed: true },
    ];
    const result = applyProfileDefaults(remembered, {
      coordinatorBackend: 'codex', coordinatorSubscriptionId: 'codex', implementers,
    }, SUBS, CATALOG);
    expect(result.team.coordinator.subscriptionId).toBe('codex');
    expect(result.team.implementers).toEqual(implementers);
    expect(result.unavailable).toEqual([]);
  });

  it('reports unavailable explicit IDs and leaves bare profile routes unqualified', () => {
    const remembered = {
      ...team({ subscriptionId: 'codex-work' }),
      implementers: [{ backend: 'codex', subscriptionId: 'codex-work', maxEffort: null }] as Team['implementers'],
    };
    const profile: Team['implementers'] = [{ backend: 'codex', subscriptionId: 'codex-old', maxEffort: null }];
    const unavailable = applyProfileDefaults(remembered, {
      coordinatorBackend: 'codex', coordinatorSubscriptionId: 'missing', implementers: profile,
    }, SUBS, CATALOG);
    expect(unavailable.team.implementers).toEqual(profile);
    expect(unavailable.unavailable).toEqual([
      expect.stringContaining('codex@missing'), expect.stringMatching(/Codex · Old.*disabled/),
    ]);
    const legacy = [{ backend: 'codex', maxEffort: 'low' }] satisfies Team['implementers'];
    expect(applyProfileDefaults(remembered, { coordinatorBackend: 'codex', implementers: legacy }, SUBS, CATALOG)
      .team.implementers).toEqual(legacy);
  });

  it('selects a compatible enabled model when the profile supplies only a stronger effort', () => {
    const remembered = team({ subscriptionId: 'codex-work', model: 'astra', effort: 'high' });
    const result = applyProfileDefaults(remembered, { coordinatorBackend: 'codex', effort: 'xhigh' }, SUBS, CATALOG);
    expect(result).toEqual({
      team: { ...remembered, coordinator: { ...remembered.coordinator, subscriptionId: 'codex', model: 'sol', effort: 'xhigh' } },
      applied: true,
      unavailable: [],
    });
  });
});
