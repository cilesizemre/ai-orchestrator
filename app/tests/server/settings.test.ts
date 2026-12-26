import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startServer, type RunningServer } from '../../server/index.js';
import {
  createSettingsStore,
  defaultNotificationSettings,
  defaultSettings,
  InvalidSettingsError,
  type Settings,
} from '../../server/settings/settingsStore.js';
import { seedSubscriptions } from '../../server/subscriptions/seed.js';
import type { SessionProfile, Subscription, Team } from '../../shared/types.js';

function seededDefaults(): Settings {
  return { ...defaultSettings(), subscriptions: seedSubscriptions() };
}

function subscription(overrides: Partial<Subscription> & Pick<Subscription, 'id'>): Subscription {
  return {
    name: overrides.id,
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

function team(overrides: Partial<Team['coordinator']> = {}): Team {
  return {
    coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto', ...overrides },
    implementers: [{ backend: 'opencode', maxEffort: 'high' }],
  };
}

function sessionProfile(name: string, subscriptionId: string): SessionProfile {
  return { name, coordinator: { ...team().coordinator, subscriptionId } };
}

function httpJson(
  port: number,
  method: 'GET' | 'PUT',
  reqPath: string,
  token: string,
  payload?: unknown,
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const bodyText = payload !== undefined ? JSON.stringify(payload) : undefined;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
    };
    if (bodyText !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(bodyText, 'utf8'));
    }
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) });
        });
      },
    );
    req.on('error', reject);
    if (bodyText !== undefined) {
      req.write(bodyText);
    }
    req.end();
  });
}

describe('settings store', () => {
  const dirsToClean: string[] = [];

  async function makeDataDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-settings-'));
    dirsToClean.push(dir);
    return dir;
  }

  async function startIsolatedServer(dataDir: string): Promise<RunningServer> {
    const home = await makeDataDir();
    return startServer({
      dataDir,
      baseEnv: { ...process.env, HOME: home },

    });
  }

  afterEach(async () => {
    while (dirsToClean.length > 0) {
      const dir = dirsToClean.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it('returns defaults on first read', async () => {
    const dataDir = await makeDataDir();
    const store = createSettingsStore(dataDir);
    const settings = await store.read();
    expect(settings).toEqual({
      lastTeam: null,
      lastTeamByRepo: {},
      sessionProfiles: {},
      subscriptions: seedSubscriptions(),
      lastRepo: null,
      teamPickerFolded: false,
      theme: 'dark',
      permissionRules: [],
      leftPanelWidth: 240,
      rightPanelWidth: 330,
      sessionActionPrefs: {},
      doneGroupFolded: {},
      notifications: defaultNotificationSettings(),
    });
  });

  it('round trips settings atomically', async () => {
    const dataDir = await makeDataDir();
    const store = createSettingsStore(dataDir);
    const next: Settings = {
      lastTeam: {
        coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto' },
        implementers: [
          { backend: 'opencode', maxEffort: 'high' },
          { backend: 'claude', maxEffort: null },
        ],
      },
      lastRepo: '/tmp/my-repo',
      teamPickerFolded: true,
      theme: 'light',
      permissionRules: [],
      leftPanelWidth: 240,
      rightPanelWidth: 330,
      sessionActionPrefs: {},
      doneGroupFolded: {},
      notifications: defaultNotificationSettings(),
      subscriptions: [subscription({ id: 'claude-work', name: 'Claude · Work', isDefault: true })],
      lastTeamByRepo: { '/tmp/my-repo': team({ subscriptionId: 'claude-work' }) },
      sessionProfiles: { work: sessionProfile('Work Claude', 'claude-work') },
    };

    const written = await store.write(next);
    expect(written).toEqual(next);

    const readBack = await store.read();
    expect(readBack).toEqual(next);

    const files = await fs.readdir(dataDir);
    expect(files).toEqual(['settings.json']);
  });

  it('merges disjoint profile saves, preserves links across subscription changes, and deletes by id', async () => {
    const dataDir = await makeDataDir();
    const store = createSettingsStore(dataDir);
    const work = sessionProfile('Work Claude', 'claude-work');
    const personal = sessionProfile('Personal Claude', 'claude');
    await Promise.all([
      store.update({ sessionProfiles: { work } }),
      store.update({ sessionProfiles: { personal } }),
    ]);
    expect((await createSettingsStore(dataDir).read()).sessionProfiles).toEqual({ work, personal });

    await store.update({ subscriptions: [subscription({ id: 'claude' })] });
    expect((await store.read()).sessionProfiles).toEqual({ work, personal });

    const changed = { ...work, name: 'Company Claude' };
    const updated = await store.update({ sessionProfiles: { work: changed, personal: null } });
    expect(updated.sessionProfiles).toEqual({ work: changed });
  });

  it('retains inherited, empty and ordered implementer chains distinctly when reading a profile', async () => {
    const dataDir = await makeDataDir();
    const store = createSettingsStore(dataDir);
    const inherited = sessionProfile('Repository chain', 'claude');
    const empty: SessionProfile = { ...sessionProfile('Coordinator only', 'claude'), implementers: [] };
    const ordered: SessionProfile = {
      ...sessionProfile('Custom chain', 'claude'),
      implementers: [
        { backend: 'codex', maxEffort: 'high', allowFixed: true },
        { backend: 'agy', maxEffort: null },
        { backend: 'opencode', maxEffort: 'medium', subscriptionId: 'opencode-legacy' },
      ],
    };

    await store.update({ sessionProfiles: { inherited, empty, ordered } });
    expect((await createSettingsStore(dataDir).read()).sessionProfiles).toEqual({ inherited, empty, ordered });

    const { implementers, ...resetToInherited } = ordered;
    await store.update({ sessionProfiles: { ordered: resetToInherited } });
    const settings = await createSettingsStore(dataDir).read();
    expect(settings.sessionProfiles.ordered).not.toHaveProperty('implementers');
  });

  it('rejects duplicate or malformed implementers in a session profile without updating it', async () => {
    const dataDir = await makeDataDir();
    const store = createSettingsStore(dataDir);
    const work = sessionProfile('Work Claude', 'claude');
    await store.update({ sessionProfiles: { work } });

    await expect(store.update({
      sessionProfiles: { work: { ...work, implementers: [{ backend: 'codex', maxEffort: null }, { backend: 'codex', maxEffort: 'low' }] } },
    })).rejects.toThrow('only include each implementer once');
    await expect(store.update({
      sessionProfiles: { work: { ...work, implementers: [{ backend: 'codex', maxEffort: 'typo' }] } },
    })).rejects.toThrow('Invalid implementer maxEffort');
    await expect(store.update({ sessionProfiles: { work: { ...work, implementers: null } } })).rejects.toThrow('Invalid session profile implementers');
    expect((await store.read()).sessionProfiles.work).toEqual(work);
  });

  it('round-trips two named accounts of the same backend in an ordered session profile', async () => {
    const dataDir = await makeDataDir();
    const store = createSettingsStore(dataDir);
    const fallbackProfile: SessionProfile = {
      ...sessionProfile('Work then personal', 'codex'),
      implementers: [
        { backend: 'claude', subscriptionId: 'claude-work', maxEffort: 'high', allowFixed: true },
        { backend: 'claude', subscriptionId: 'claude-personal', maxEffort: 'medium' },
      ],
    };
    await store.update({ sessionProfiles: { fallback: fallbackProfile } });
    expect((await createSettingsStore(dataDir).read()).sessionProfiles.fallback).toEqual(fallbackProfile);
  });

  it('rejects invalid or duplicate session profile patches without applying partial updates', async () => {
    const dataDir = await makeDataDir();
    const store = createSettingsStore(dataDir);
    const work = sessionProfile('Work Claude', 'claude-work');
    await store.update({ sessionProfiles: { work } });
    await expect(store.update({
      sessionProfiles: { personal: sessionProfile('  work CLAUDE  ', 'claude') },
    })).rejects.toThrow('already exists');
    await expect(store.update({
      sessionProfiles: { work: null, invalid: { ...work, coordinator: { ...work.coordinator, subscriptionId: undefined } } },
    })).rejects.toThrow('Invalid subscription id for the session profile');
    await expect(store.update({ sessionProfiles: { ['__proto__']: work } })).rejects.toThrow('Invalid session profile id');
    expect((await store.read()).sessionProfiles).toEqual({ work });
  });

  it('keeps valid session profiles and backs up malformed entries on read', async () => {
    const dataDir = await makeDataDir();
    const work = sessionProfile('Work Claude', 'claude-work');
    const original = {
      ...seededDefaults(),
      sessionProfiles: { work, malformed: { name: '' }, duplicate: sessionProfile('WORK CLAUDE', 'claude') },
    };
    await fs.writeFile(path.join(dataDir, 'settings.json'), JSON.stringify(original), 'utf8');
    const settings = await createSettingsStore(dataDir).read();
    expect(settings.sessionProfiles).toEqual({ work });
    const backups = (await fs.readdir(dataDir)).filter((name) => name.startsWith('settings.json.bad-'));
    expect(backups).toHaveLength(1);
    expect(JSON.parse(await fs.readFile(path.join(dataDir, backups[0]!), 'utf8'))).toEqual(original);
  });

  it('moves a corrupt settings file to settings.json.bad-<time> and returns defaults', async () => {
    const dataDir = await makeDataDir();
    const settingsPath = path.join(dataDir, 'settings.json');
    const corruptContent = '{not valid json';
    await fs.writeFile(settingsPath, corruptContent, 'utf8');

    const store = createSettingsStore(dataDir);
    const settings = await store.read();
    expect(settings).toEqual(seededDefaults());

    const files = (await fs.readdir(dataDir)).sort();
    expect(files).toHaveLength(2);
    expect(files[0]).toBe('settings.json');
    const backupName = files[1];
    expect(backupName).toMatch(/^settings\.json\.bad-\d+$/);
    const backupContent = await fs.readFile(path.join(dataDir, backupName ?? ''), 'utf8');
    expect(backupContent).toBe(corruptContent);
  });

  it('still treats a settings file whose root is not an object as corrupt', async () => {
    const dataDir = await makeDataDir();
    await fs.writeFile(path.join(dataDir, 'settings.json'), '[]', 'utf8');

    const store = createSettingsStore(dataDir);

    expect(await store.read()).toEqual(seededDefaults());
    expect(store.corruptBackupPath()).toMatch(/settings\.json\.bad-\d+$/);
  });

  it('flags an empty settings file that was moved aside in GET /api/settings', async () => {
    const dataDir = await makeDataDir();
    await fs.writeFile(path.join(dataDir, 'settings.json'), '', 'utf8');
    const server: RunningServer = await startIsolatedServer(dataDir);
    try {
      const res = await httpJson(server.port, 'GET', '/api/settings', server.token);
      expect(res.status).toBe(200);
      const body = res.body as Record<string, unknown>;
      const backups = (await fs.readdir(dataDir)).filter((name) => name.startsWith('settings.json.bad-'));
      expect(backups).toHaveLength(1);
      expect(body.corruptSettingsBackup).toBe(path.join(dataDir, backups[0]!));
      const { corruptSettingsBackup: _flag, ...settings } = body;
      expect(settings).toEqual(seededDefaults());
    } finally {
      await server.close();
    }
  });

  it('serves GET and PUT /api/settings over HTTP', async () => {
    const dataDir = await makeDataDir();
    const server: RunningServer = await startIsolatedServer(dataDir);
    try {
      const initial = await httpJson(server.port, 'GET', '/api/settings', server.token);
      expect(initial.status).toBe(200);
      expect(initial.body).toEqual(seededDefaults());

      const updated = await httpJson(server.port, 'PUT', '/api/settings', server.token, {
        theme: 'light',
        teamPickerFolded: true,
        lastRepo: '/Users/example/dev/proj',
      });
      expect(updated.status).toBe(200);
      expect(updated.body).toEqual({
        ...seededDefaults(),
        theme: 'light',
        teamPickerFolded: true,
        lastRepo: '/Users/example/dev/proj',
      });

      const reloaded = await httpJson(server.port, 'GET', '/api/settings', server.token);
      expect(reloaded.status).toBe(200);
      expect(reloaded.body).toEqual(updated.body);

      const bad = await httpJson(server.port, 'PUT', '/api/settings', server.token, {
        theme: 'purple',
      });
      expect(bad.status).toBe(400);
    } finally {
      await server.close();
    }
  });

  it('persists valid panel widths and rejects invalid panel widths over HTTP', async () => {
    const dataDir = await makeDataDir();
    const server: RunningServer = await startIsolatedServer(dataDir);
    try {
      const updated = await httpJson(server.port, 'PUT', '/api/settings', server.token, {
        leftPanelWidth: 300,
        rightPanelWidth: 500,
      });
      expect(updated.status).toBe(200);
      expect(updated.body).toEqual({
        ...seededDefaults(),
        leftPanelWidth: 300,
        rightPanelWidth: 500,
      });

      const badLeft = await httpJson(server.port, 'PUT', '/api/settings', server.token, {
        leftPanelWidth: 100,
      });
      expect(badLeft.status).toBe(400);

      const badRight = await httpJson(server.port, 'PUT', '/api/settings', server.token, {
        rightPanelWidth: 9999,
      });
      expect(badRight.status).toBe(400);

      const badType = await httpJson(server.port, 'PUT', '/api/settings', server.token, {
        leftPanelWidth: '300',
      });
      expect(badType.status).toBe(400);

      const afterBad = await httpJson(server.port, 'GET', '/api/settings', server.token);
      expect(afterBad.status).toBe(200);
      expect(afterBad.body).toEqual(updated.body);
    } finally {
      await server.close();
    }
  });

  it('falls back to default panel width on invalid disk values without moving the file', async () => {
    const dataDir = await makeDataDir();
    const rule = {
      id: 'rule-1',
      repo: '/work/demo',
      kind: 'execute',
      pattern: 'npm test',
      createdAt: '2026-11-26T00:00:00.000Z',
    };
    await fs.writeFile(
      path.join(dataDir, 'settings.json'),
      JSON.stringify({
        theme: 'light',
        permissionRules: [rule],
        leftPanelWidth: 5,
      }),
      'utf8',
    );

    const store = createSettingsStore(dataDir);
    const settings = await store.read();
    expect(settings).toEqual({
      ...seededDefaults(),
      theme: 'light',
      permissionRules: [rule],
      leftPanelWidth: 240,
      rightPanelWidth: 330,
    });

    const files = await fs.readdir(dataDir);
    expect(files).toEqual(['settings.json']);
  });

  it('fills default panel widths when reading a legacy settings file without width fields', async () => {
    const dataDir = await makeDataDir();
    await fs.writeFile(
      path.join(dataDir, 'settings.json'),
      JSON.stringify({
        theme: 'light',
        teamPickerFolded: true,
      }),
      'utf8',
    );

    const store = createSettingsStore(dataDir);
    const settings = await store.read();
    expect(settings).toEqual({
      ...seededDefaults(),
      theme: 'light',
      teamPickerFolded: true,
      leftPanelWidth: 240,
      rightPanelWidth: 330,
    });
  });

  it('serializes concurrent updates so neither change is lost and errors do not break the queue', async () => {
    const dataDir = await makeDataDir();
    const store = createSettingsStore(dataDir);

    await Promise.all([
      store.update({ theme: 'light' }),
      store.update({ leftPanelWidth: 300 }),
    ]);

    const afterConcurrent = await store.read();
    expect(afterConcurrent).toEqual({
      ...seededDefaults(),
      theme: 'light',
      leftPanelWidth: 300,
    });

    const [failed, succeeded] = await Promise.allSettled([
      store.update({ rightPanelWidth: 9999 }),
      store.update({ rightPanelWidth: 420 }),
    ]);
    expect(failed.status).toBe('rejected');
    expect(succeeded.status).toBe('fulfilled');

    const finalSettings = await store.read();
    expect(finalSettings).toEqual({
      ...seededDefaults(),
      theme: 'light',
      leftPanelWidth: 300,
      rightPanelWidth: 420,
    });
  });

  it('defaults missing lastTeam coordinator mode to auto, round-trips plan, and rejects bypassPermissions', async () => {
    const dataDir = await makeDataDir();
    const settingsPath = path.join(dataDir, 'settings.json');
    await fs.writeFile(
      settingsPath,
      JSON.stringify({
        lastTeam: {
          coordinator: { backend: 'claude', model: 'opus', effort: 'high' },
          implementers: [{ backend: 'opencode', maxEffort: 'high' }],
        },
      }),
      'utf8',
    );

    const store = createSettingsStore(dataDir);
    const loaded = await store.read();
    expect(loaded.lastTeam?.coordinator.mode).toBe('auto');

    const withPlan = await store.update({
      lastTeam: {
        coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'plan' },
        implementers: [{ backend: 'opencode', maxEffort: 'high' }],
      },
    });
    expect(withPlan.lastTeam?.coordinator.mode).toBe('plan');
    expect((await store.read()).lastTeam?.coordinator.mode).toBe('plan');

    await expect(
      store.update({
        lastTeam: {
          coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'bypassPermissions' },
          implementers: [{ backend: 'opencode', maxEffort: 'high' }],
        },
      }),
    ).rejects.toThrow(InvalidSettingsError);

    const server: RunningServer = await startIsolatedServer(dataDir);
    try {
      const bad = await httpJson(server.port, 'PUT', '/api/settings', server.token, {
        lastTeam: {
          coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'bypassPermissions' },
          implementers: [{ backend: 'opencode', maxEffort: 'high' }],
        },
      });
      expect(bad.status).toBe(400);
    } finally {
      await server.close();
    }

    const corruptDir = await makeDataDir();
    await fs.writeFile(
      path.join(corruptDir, 'settings.json'),
      JSON.stringify({
        lastTeam: {
          coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'bypassPermissions' },
          implementers: [{ backend: 'opencode', maxEffort: 'high' }],
        },
      }),
      'utf8',
    );
    const corruptStore = createSettingsStore(corruptDir);
    expect(await corruptStore.read()).toEqual(seededDefaults());
    const files = (await fs.readdir(corruptDir)).sort();
    expect(files).toHaveLength(2);
    expect(files[0]).toBe('settings.json');
    expect(files[1]).toMatch(/^settings\.json\.bad-\d+$/);
  });

  it('persists, resets, and validates sessionActionPrefs and doneGroupFolded and defaults legacy files', async () => {
    const dataDir = await makeDataDir();
    await fs.writeFile(
      path.join(dataDir, 'settings.json'),
      JSON.stringify({ theme: 'dark' }),
      'utf8',
    );

    const store = createSettingsStore(dataDir);
    const legacy = await store.read();
    expect(legacy.sessionActionPrefs).toEqual({});
    expect(legacy.doneGroupFolded).toEqual({});

    const saved = await store.update({
      sessionActionPrefs: {
        markDone: { removeWorktree: true },
        delete: { removeWorktree: false },
      },
      doneGroupFolded: {
        '/tmp/repo-a': true,
        '/tmp/repo-b': false,
      },
    });
    expect(saved.sessionActionPrefs).toEqual({
      markDone: { removeWorktree: true },
      delete: { removeWorktree: false },
    });
    expect(saved.doneGroupFolded).toEqual({
      '/tmp/repo-a': true,
      '/tmp/repo-b': false,
    });

    const reset = await store.update({
      sessionActionPrefs: {},
      doneGroupFolded: {},
    });
    expect(reset.sessionActionPrefs).toEqual({});
    expect(reset.doneGroupFolded).toEqual({});

    await expect(
      store.update({ sessionActionPrefs: { unknownKey: { removeWorktree: true } } }),
    ).rejects.toThrow(InvalidSettingsError);
    await expect(
      store.update({ sessionActionPrefs: { markDone: { removeWorktree: 'yes' } } }),
    ).rejects.toThrow(InvalidSettingsError);
    await expect(
      store.update({ doneGroupFolded: { '': true } }),
    ).rejects.toThrow(InvalidSettingsError);
    await expect(
      store.update({ doneGroupFolded: { '/tmp/repo': 'yes' } }),
    ).rejects.toThrow(InvalidSettingsError);

    const server: RunningServer = await startIsolatedServer(dataDir);
    try {
      const okPut = await httpJson(server.port, 'PUT', '/api/settings', server.token, {
        sessionActionPrefs: { markDone: { removeWorktree: true } },
        doneGroupFolded: { '/tmp/repo': true },
      });
      expect(okPut.status).toBe(200);

      const badPref = await httpJson(server.port, 'PUT', '/api/settings', server.token, {
        sessionActionPrefs: { extra: { removeWorktree: true } },
      });
      expect(badPref.status).toBe(400);

      const badFolded = await httpJson(server.port, 'PUT', '/api/settings', server.token, {
        doneGroupFolded: { '/tmp/repo': 123 },
      });
      expect(badFolded.status).toBe(400);
    } finally {
      await server.close();
    }
  });

  it('persists, partially merges, validates, and defaults notifications settings', async () => {
    const dataDir = await makeDataDir();
    const store = createSettingsStore(dataDir);

    const initial = await store.read();
    expect(initial.notifications).toEqual({
      enabled: true,
      when: 'inactive-session',
      sound: true,
      events: {
        permission: true,
        turnFinished: true,
        turnError: true,
        stageFinished: false,
        stageNeedsYou: true,
      },
    });

    const afterSound = await store.update({ notifications: { sound: false } });
    expect(afterSound.notifications).toEqual({
      enabled: true,
      when: 'inactive-session',
      sound: false,
      events: {
        permission: true,
        turnFinished: true,
        turnError: true,
        stageFinished: false,
        stageNeedsYou: true,
      },
    });

    const afterWhen = await store.update({ notifications: { when: 'always' } });
    expect(afterWhen.notifications).toEqual({
      enabled: true,
      when: 'always',
      sound: false,
      events: {
        permission: true,
        turnFinished: true,
        turnError: true,
        stageFinished: false,
        stageNeedsYou: true,
      },
    });

    const afterEvent = await store.update({ notifications: { events: { stageFinished: true } } });
    expect(afterEvent.notifications).toEqual({
      enabled: true,
      when: 'always',
      sound: false,
      events: {
        permission: true,
        turnFinished: true,
        turnError: true,
        stageFinished: true,
        stageNeedsYou: true,
      },
    });

    expect((await store.read()).notifications).toEqual(afterEvent.notifications);

    const invalidPatches: unknown[] = [
      { notifications: null },
      { notifications: 'on' },
      { notifications: { enabled: 'yes' } },
      { notifications: { when: 'never' } },
      { notifications: { sound: 1 } },
      { notifications: { extra: true } },
      { notifications: { events: null } },
      { notifications: { events: [] } },
      { notifications: { events: { permission: 'true' } } },
      { notifications: { events: { unknownEvent: true } } },
    ];
    for (const patch of invalidPatches) {
      await expect(store.update(patch)).rejects.toThrow(InvalidSettingsError);
    }

    const server: RunningServer = await startIsolatedServer(dataDir);
    try {
      const okPut = await httpJson(server.port, 'PUT', '/api/settings', server.token, {
        notifications: { enabled: false, events: { turnError: false } },
      });
      expect(okPut.status).toBe(200);
      expect((okPut.body as Settings).notifications).toEqual({
        enabled: false,
        when: 'always',
        sound: false,
        events: {
          permission: true,
          turnFinished: true,
          turnError: false,
          stageFinished: true,
          stageNeedsYou: true,
        },
      });

      for (const patch of invalidPatches) {
        const res = await httpJson(server.port, 'PUT', '/api/settings', server.token, patch);
        expect(res.status).toBe(400);
      }
    } finally {
      await server.close();
    }

    const legacyDir = await makeDataDir();
    await fs.writeFile(path.join(legacyDir, 'settings.json'), JSON.stringify({ theme: 'light' }), 'utf8');
    const legacySettings = await createSettingsStore(legacyDir).read();
    expect(legacySettings.notifications).toEqual(defaultNotificationSettings());

    const partialDir = await makeDataDir();
    await fs.writeFile(
      path.join(partialDir, 'settings.json'),
      JSON.stringify({
        theme: 'dark',
        notifications: {
          when: 'unfocused',
          events: { stageFinished: true },
        },
      }),
      'utf8',
    );
    const partialSettings = await createSettingsStore(partialDir).read();
    expect(partialSettings.notifications).toEqual({
      enabled: true,
      when: 'unfocused',
      sound: true,
      events: {
        permission: true,
        turnFinished: true,
        turnError: true,
        stageFinished: true,
        stageNeedsYou: true,
      },
    });
  });
});

describe('settings store subscriptions', () => {
  const dirsToClean: string[] = [];

  async function makeDataDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-subs-'));
    dirsToClean.push(dir);
    return dir;
  }

  async function writeSettingsFile(dataDir: string, value: Record<string, unknown>, versioned = true): Promise<void> {
    const persisted = versioned && Array.isArray(value.subscriptions)
      ? { ...value, _subscriptionSeedVersion: 2 }
      : value;
    await fs.writeFile(path.join(dataDir, 'settings.json'), JSON.stringify(persisted), 'utf8');
  }

  async function badCopies(dataDir: string): Promise<string[]> {
    return (await fs.readdir(dataDir)).filter((name) => name.startsWith('settings.json.bad-')).sort();
  }

  async function readSettingsFile(dataDir: string): Promise<Record<string, unknown>> {
    return JSON.parse(await fs.readFile(path.join(dataDir, 'settings.json'), 'utf8')) as Record<string, unknown>;
  }

  const legacyFile = { theme: 'light', lastTeam: team() };

  afterEach(async () => {
    while (dirsToClean.length > 0) {
      const dir = dirsToClean.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it('persists the new stage alert default without replacing saved preferences or deleted accounts', async () => {
    const dataDir = await makeDataDir();
    await writeSettingsFile(dataDir, {
      subscriptions: [],
      notifications: { events: { stageFinished: true } },
    });

    const store = createSettingsStore(dataDir);

    const [first, second] = await Promise.all([store.read(), store.read()]);
    expect(first.notifications.events).toMatchObject({ stageFinished: true, stageNeedsYou: true });
    expect(second).toEqual(first);
    expect(first.subscriptions).toEqual([]);

    expect(await readSettingsFile(dataDir)).toMatchObject({
      subscriptions: [],
      notifications: { events: { stageFinished: true, stageNeedsYou: true } },
    });

    await store.update({ notifications: { events: { stageNeedsYou: false } } });
    expect((await createSettingsStore(dataDir).read()).notifications.events).toMatchObject({
      stageFinished: true,
      stageNeedsYou: false,
    });
  });

  it('seeds a legacy file once and writes the list to disk', async () => {
    const dataDir = await makeDataDir();
    await writeSettingsFile(dataDir, legacyFile);

    const first = await createSettingsStore(dataDir).read();

    expect(first.subscriptions).toEqual(seedSubscriptions());
    expect(first.theme).toBe('light');
    expect(first.lastTeam).toEqual(team());
    expect((await readSettingsFile(dataDir)).subscriptions).toEqual(seedSubscriptions());

    const second = await createSettingsStore(dataDir).read();

    expect(second).toEqual(first);

  });

  it('seeds a missing file', async () => {
    const dataDir = await makeDataDir();

    const settings = await createSettingsStore(dataDir).read();

    expect(settings).toEqual({ ...defaultSettings(), subscriptions: seedSubscriptions() });
    expect((await readSettingsFile(dataDir)).subscriptions).toEqual(seedSubscriptions());
  });

  it('does not reseed an empty list', async () => {
    const dataDir = await makeDataDir();
    await writeSettingsFile(dataDir, { subscriptions: [] });

    const settings = await createSettingsStore(dataDir).read();

    expect(settings.subscriptions).toEqual([]);

  });

  it('backs up legacy Claude accounts before persisting the release settings migration', async () => {
    const dataDir = await makeDataDir();
    const settingsFile = path.join(dataDir, 'settings.json');
    const retired = subscription({
      id: 'legacy-claude', backend: 'claude', configDir: '~/.legacy',
      preLaunchCommand: 'exit 99', env: { CLAUDE_CODE_OAUTH_TOKEN: 'fixture-retired-token' },
    });
    const active = subscription({ id: 'go-work', backend: 'opencode' });
    const before = JSON.stringify({ _subscriptionSeedVersion: 1, subscriptions: [retired, active] });
    await fs.writeFile(settingsFile, before, { mode: 0o600 });

    const store = createSettingsStore(dataDir);
    const [settings, concurrent] = await Promise.all([store.read(), store.read()]);
    expect(settings).toEqual(concurrent);
    expect(settings.subscriptions.map((sub) => sub.id)).toEqual([active.id]);
    expect((await readSettingsFile(dataDir))._subscriptionSeedVersion).toBe(2);
    expect(await fs.readFile(settingsFile, 'utf8')).not.toContain('fixture-retired-token');
    const backups = await badCopies(dataDir);
    expect(backups).toHaveLength(1);
    const backup = path.join(dataDir, backups[0]!);
    expect(await fs.readFile(backup, 'utf8')).toBe(before);
    expect((await fs.stat(backup)).mode & 0o777).toBe(0o600);
    expect((await createSettingsStore(dataDir).read()).subscriptions).toEqual(settings.subscriptions);
    await expect(store.update({ subscriptions: [retired] })).rejects.toThrow('Invalid backend');
    await expect(store.update({
      subscriptions: [{ ...active, env: { CLAUDE_CODE_OAUTH_TOKEN: 'fixture-retired-token' } }],
    })).rejects.toThrow('Env key "CLAUDE_CODE_OAUTH_TOKEN" is reserved');
  });

  it('adds Codex once to already seeded settings without replacing custom accounts or teams', async () => {
    const dataDir = await makeDataDir();
    const custom = subscription({ id: 'claude-work', isDefault: true, env: { WORKSPACE_TOKEN: 'retained' }, models: ['opus'] });
    const savedTeam = team({ subscriptionId: custom.id });
    await writeSettingsFile(dataDir, {
      theme: 'light', subscriptions: [custom], lastTeam: savedTeam, lastTeamByRepo: { '/repo': savedTeam },
    }, false);

    const settings = await createSettingsStore(dataDir).read();

    expect(settings).toMatchObject({ theme: 'light', lastTeam: savedTeam, lastTeamByRepo: { '/repo': savedTeam } });
    expect(settings.subscriptions[0]).toEqual(custom);
    expect(settings.subscriptions[1]).toMatchObject({ id: 'codex', name: 'Codex · ChatGPT', backend: 'codex', env: {}, configDir: null });
    expect(settings).not.toHaveProperty('_subscriptionSeedVersion');
    expect((await readSettingsFile(dataDir))._subscriptionSeedVersion).toBe(2);

    expect(await createSettingsStore(dataDir).read()).toEqual(settings);
  });

  it('preserves a custom disabled Codex account without adding another', async () => {
    const dataDir = await makeDataDir();
    const codex = subscription({ id: 'work-account', backend: 'codex', enabled: false, env: { CODEX_HOME: '/accounts/work' }, models: ['astra'] });
    await writeSettingsFile(dataDir, { subscriptions: [codex] }, false);
    const settings = await createSettingsStore(dataDir).read();
    expect(settings.subscriptions).toEqual([codex]);
    expect((await readSettingsFile(dataDir))._subscriptionSeedVersion).toBe(2);
  });

  it('uses unique ids and names when migration encounters a different provider using Codex labels', async () => {
    const dataDir = await makeDataDir();
    const existing = subscription({ id: 'codex', name: 'CODEX · CHATGPT', isDefault: true });
    await writeSettingsFile(dataDir, { subscriptions: [existing] }, false);
    const settings = await createSettingsStore(dataDir).read();
    expect(settings.subscriptions).toEqual([existing, expect.objectContaining({ id: 'codex-2', name: 'Codex · ChatGPT 2', backend: 'codex' })]);
    await expect(createSettingsStore(dataDir).update({ subscriptions: settings.subscriptions })).resolves.toEqual(settings);
  });

  it('does not resurrect Codex after deletion and restart', async () => {
    const dataDir = await makeDataDir();
    await writeSettingsFile(dataDir, { subscriptions: [] }, false);
    const store = createSettingsStore(dataDir);
    expect((await store.read()).subscriptions.map((sub) => sub.backend)).toEqual(['codex']);
    await store.update({ subscriptions: [] });
    expect((await store.read()).subscriptions).toEqual([]);
    expect((await createSettingsStore(dataDir).read()).subscriptions).toEqual([]);
  });

  it('serializes provider migration with concurrent reads and subscription updates', async () => {
    const dataDir = await makeDataDir();
    const old = subscription({ id: 'claude-work', isDefault: true });
    await writeSettingsFile(dataDir, { subscriptions: [old] }, false);
    const store = createSettingsStore(dataDir);
    const [a, b, updated] = await Promise.all([store.read(), store.read(), store.update({ theme: 'light' })]);
    for (const settings of [a, b, updated]) {
      expect(settings.subscriptions.filter((sub) => sub.backend === 'codex')).toHaveLength(1);
      expect(settings.subscriptions[0]).toEqual(old);
    }
    expect((await store.read()).theme).toBe('light');
    expect((await readSettingsFile(dataDir))._subscriptionSeedVersion).toBe(2);
  });

  it('backs up invalid legacy entries before provider migration writes cleaned settings', async () => {
    const dataDir = await makeDataDir();
    const valid = subscription({ id: 'claude-work', isDefault: true });
    const original = { theme: 'light', subscriptions: [valid, { id: 'Bad Id' }] };
    await writeSettingsFile(dataDir, original, false);
    const settings = await createSettingsStore(dataDir).read();
    const backups = await badCopies(dataDir);

    expect(settings.subscriptions).toEqual([valid, expect.objectContaining({ backend: 'codex' })]);
    expect(backups).toHaveLength(1);
    expect(JSON.parse(await fs.readFile(path.join(dataDir, backups[0]!), 'utf8'))).toEqual(original);
    expect(await readSettingsFile(dataDir)).toMatchObject({ _subscriptionSeedVersion: 2, subscriptions: settings.subscriptions });
  });

  it('rejects each invalid subscription rule on update', async () => {
    const dataDir = await makeDataDir();
    const store = createSettingsStore(dataDir);
    const valid = subscription({ id: 'claude-work', name: 'Claude · Work', isDefault: true });
    const invalidLists: Subscription[][] = [
      [{ ...valid, env: { AI_FOO: 'x' } }],
      [{ ...valid, env: { '1A': 'x' } }],
      [{ ...valid, env: { PATH: '/bin' } }],
      [{ ...valid, env: { CLAUDECODE: '1' } }],
      [{ ...valid, env: { FOO: 'a\x00b' } }],
      [subscription({ id: 'agy-work', backend: 'agy', configDir: '~/.agy' })],
      [{ ...valid, configDir: 'relative' }],
      [{ ...valid, configDir: '~/a\nb' }],
      [{ ...valid, keychainService: ' ' }],
      [{ ...valid, keychainService: 'work\npersonal' }],
      [{ ...valid, keychainService: 'x'.repeat(256) }],
      [subscription({ id: 'agy-work', backend: 'agy', keychainService: 'agy-work' })],
      [{ ...valid, models: [] }],
      [{ ...valid, models: ['opus', 'opus'] }],
      [{ ...valid, id: 'Bad Id' }],
      [{ ...valid, name: '   ' }],
      [{ ...valid, name: 'x'.repeat(61) }],
      [{ ...valid, preLaunchCommand: 'a\nb' }],
      [{ ...valid, preLaunchCommand: '  ' }],
      [valid, { ...valid, name: 'Other' }],
      [valid, { ...valid, id: 'claude-other', name: 'claude · WORK', isDefault: false }],
      [valid, { ...valid, id: 'claude-other', name: 'Other' }],
    ];

    for (const subscriptions of invalidLists) {
      await expect(store.update({ subscriptions }), JSON.stringify(subscriptions)).rejects.toThrow(
        InvalidSettingsError,
      );
    }

    const tooManyKeys = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`KEY_${i}`, 'v']));
    await expect(store.update({ subscriptions: [{ ...valid, env: tooManyKeys }] })).rejects.toThrow(
      InvalidSettingsError,
    );
  });

  it('round-trips supported Keychain references and DeepSeek config directories', async () => {
    const dataDir = await makeDataDir();
    const store = createSettingsStore(dataDir);
    const namedDeepseek = subscription({
      id: 'deepseek-secondary',
      keychainService: 'deepseek-secondary-key',
    });
    const deepseek = subscription({
      id: 'deepseek-work',
      backend: 'deepseek',
      configDir: '~/Work DeepSeek',
      keychainService: 'deepseek-work-key',
      isDefault: true,
    });
    const codex = subscription({ id: 'codex', backend: 'codex', isDefault: true });
    await store.update({ subscriptions: [namedDeepseek, deepseek, codex] });
    expect((await createSettingsStore(dataDir).read()).subscriptions).toEqual([namedDeepseek, deepseek, codex]);
  });

  it('accepts and trims a valid subscription', async () => {
    const dataDir = await makeDataDir();
    const store = createSettingsStore(dataDir);

    const updated = await store.update({
      subscriptions: [
        subscription({
          id: 'claude-work',
          name: '  Claude · Work  ',
          isDefault: true,
          configDir: '~/.claude-work',
          preLaunchCommand: '  sync --links  ',
          env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1', API_TOKEN: 'secret' },
          models: ['opus'],
        }),
      ],
    });

    expect(updated.subscriptions[0]).toMatchObject({
      name: 'Claude · Work',
      preLaunchCommand: 'sync --links',
      env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1', API_TOKEN: 'secret' },
      models: ['opus'],
    });
  });

  it('makes the first enabled subscription the default when a backend has none', async () => {
    const dataDir = await makeDataDir();
    const store = createSettingsStore(dataDir);

    const updated = await store.update({
      subscriptions: [
        subscription({ id: 'claude-off', enabled: false }),
        subscription({ id: 'claude-a' }),
        subscription({ id: 'claude-b' }),
        subscription({ id: 'agy-off', backend: 'agy', enabled: false }),
      ],
    });

    expect(updated.subscriptions.map((s) => [s.id, s.isDefault])).toEqual([
      ['claude-off', false],
      ['claude-a', true],
      ['claude-b', false],
      ['agy-off', false],
    ]);
    await expect(store.update({ subscriptions: updated.subscriptions })).resolves.toEqual(updated);
  });

  it('writes settings.json with mode 0600', async () => {
    const dataDir = await makeDataDir();
    const store = createSettingsStore(dataDir);

    await store.update({ theme: 'light' });

    const stat = await fs.stat(path.join(dataDir, 'settings.json'));
    expect(stat.mode & 0o777).toBe(0o600);
  });

  it('drops invalid entries from the file and keeps the rest', async () => {
    const dataDir = await makeDataDir();
    const rule = {
      id: 'rule-1',
      repo: '/work/demo',
      kind: 'execute',
      pattern: 'npm test',
      createdAt: '2026-11-26T00:00:00.000Z',
    };
    const valid = subscription({ id: 'claude-work', isDefault: true });
    await writeSettingsFile(dataDir, {
      theme: 'light',
      permissionRules: [rule],
      subscriptions: [
        valid,
        subscription({ id: 'agy-bad', backend: 'agy', configDir: '~/.agy' }),
        { ...valid, name: 'Same id' },
        'not an object',
      ],
      lastTeamByRepo: {
        '/repo/a': team(),
        '/repo/b': { coordinator: { backend: 'nope' } },
      },
    });

    const settings = await createSettingsStore(dataDir).read();

    expect(settings.subscriptions).toEqual([valid]);
    expect(settings.theme).toBe('light');
    expect(settings.permissionRules).toEqual([rule]);
    expect(settings.lastTeamByRepo).toEqual({ '/repo/a': team() });
    expect(settings.notifications.events.stageNeedsYou).toBe(true);
    const backups = await badCopies(dataDir);
    expect(backups).toHaveLength(1);
    expect(await fs.readFile(path.join(dataDir, backups[0] ?? ''), 'utf8')).toBe(
      await fs.readFile(path.join(dataDir, 'settings.json'), 'utf8'),
    );
    expect((await fs.stat(path.join(dataDir, backups[0] ?? ''))).mode & 0o777).toBe(0o600);
  });

  it('ignores unknown keys from a newer build and keeps the rest of the file', async () => {
    const dataDir = await makeDataDir();
    const account = subscription({
      id: 'deepseek-work', isDefault: true, preLaunchCommand: 'echo ready', env: { WORKSPACE_TOKEN: 'kept' },
    });
    const rule = { id: 'rule-1', repo: '/work/demo', kind: 'execute', pattern: 'npm test', createdAt: '2026-11-26T00:00:00.000Z' };
    const work = sessionProfile('Work', account.id);
    await writeSettingsFile(dataDir, {
      theme: 'light',
      permissionRules: [rule],
      subscriptions: [account],
      sessionProfiles: { work },
      lastTeam: team(),
      notifications: { sound: false, futureSetting: 1, events: { stageNeedsYou: false, futureEvent: true } },
      sessionActionPrefs: { markDone: { removeWorktree: true }, archive: { removeWorktree: true } },
    });

    const settings = await createSettingsStore(dataDir).read();

    expect(settings).toMatchObject({
      theme: 'light', permissionRules: [rule], subscriptions: [account], sessionProfiles: { work }, lastTeam: team(),
    });
    expect(settings.sessionActionPrefs).toEqual({ markDone: { removeWorktree: true } });
    const defaults = defaultNotificationSettings();
    expect(settings.notifications).toEqual({ ...defaults, sound: false, events: { ...defaults.events, stageNeedsYou: false } });
    expect(await badCopies(dataDir)).toEqual([]);
  });

  it('drops only a malformed rule or value and keeps accounts, other rules and profiles', async () => {
    const dataDir = await makeDataDir();
    const account = subscription({
      id: 'deepseek-work', isDefault: true, preLaunchCommand: 'echo ready', env: { WORKSPACE_TOKEN: 'kept' },
    });
    const rule = { id: 'rule-1', repo: '/work/demo', kind: 'execute', pattern: 'npm test', createdAt: '2026-11-26T00:00:00.000Z' };
    const { createdAt: _missing, ...ruleWithoutDate } = { ...rule, id: 'rule-2' };
    const work = sessionProfile('Work', account.id);
    const original = {
      theme: 'light',
      permissionRules: [rule, ruleWithoutDate],
      subscriptions: [account],
      sessionProfiles: { work },
      notifications: { when: 'never', sound: false, events: { turnError: 'no', stageNeedsYou: true } },
      doneGroupFolded: { '/repo/a': true, '/repo/b': 'yes' },
    };
    await writeSettingsFile(dataDir, original);

    const settings = await createSettingsStore(dataDir).read();

    expect(settings).toMatchObject({
      theme: 'light', permissionRules: [rule], subscriptions: [account], sessionProfiles: { work },
    });
    expect(settings.notifications).toEqual({ ...defaultNotificationSettings(), sound: false });
    expect(settings.doneGroupFolded).toEqual({ '/repo/a': true });
    const backups = await badCopies(dataDir);
    expect(backups).toHaveLength(1);
    expect(JSON.parse(await fs.readFile(path.join(dataDir, backups[0]!), 'utf8'))).toEqual({
      ...original, _subscriptionSeedVersion: 2,
    });
  });

  it('copies the file once per distinct set of dropped entries', async () => {
    const dataDir = await makeDataDir();
    const valid = subscription({ id: 'claude-work', isDefault: true });
    await writeSettingsFile(dataDir, { subscriptions: [valid, { id: 'Bad Id' }] });
    const store = createSettingsStore(dataDir);

    await Promise.all([store.read(), store.read()]);
    await store.read();
    expect(await badCopies(dataDir)).toHaveLength(1);

    await writeSettingsFile(dataDir, { theme: 'light', subscriptions: [valid, { id: 'Bad Id' }] });
    await store.read();
    expect(await badCopies(dataDir)).toHaveLength(1);

    await writeSettingsFile(dataDir, { subscriptions: [valid], lastTeamByRepo: { '/repo/b': { coordinator: {} } } });
    await store.read();
    expect(await badCopies(dataDir)).toHaveLength(2);
  });

  it('copies the file when lastTeamByRepo is not an object', async () => {
    const dataDir = await makeDataDir();
    await writeSettingsFile(dataDir, { subscriptions: [], lastTeamByRepo: ['nope'] });

    const settings = await createSettingsStore(dataDir).read();

    expect(settings.lastTeamByRepo).toEqual({});
    expect(await badCopies(dataDir)).toHaveLength(1);
  });

  it('seeds a subscriptions value that is not a list and keeps a copy of the file', async () => {
    const dataDir = await makeDataDir();
    const original = { theme: 'light', subscriptions: { claude: 'x' } };
    await writeSettingsFile(dataDir, original);

    const settings = await createSettingsStore(dataDir).read();

    expect(settings.subscriptions).toEqual(seedSubscriptions());
    expect((await readSettingsFile(dataDir)).subscriptions).toEqual(seedSubscriptions());
    const backups = await badCopies(dataDir);
    expect(backups).toHaveLength(1);
    expect(JSON.parse(await fs.readFile(path.join(dataDir, backups[0] ?? ''), 'utf8'))).toEqual(original);
  });

  it('never makes a disabled subscription the default', async () => {
    const dataDir = await makeDataDir();
    const store = createSettingsStore(dataDir);

    const updated = await store.update({
      subscriptions: [
        subscription({ id: 'claude-off', enabled: false, isDefault: true }),
        subscription({ id: 'claude-a' }),
        subscription({ id: 'agy-off', backend: 'agy', enabled: false, isDefault: true }),
        subscription({ id: 'agy-on', backend: 'agy', isDefault: true }),
      ],
    });

    expect(updated.subscriptions.map((s) => [s.id, s.isDefault])).toEqual([
      ['claude-off', false],
      ['claude-a', true],
      ['agy-off', false],
      ['agy-on', true],
    ]);

    await writeSettingsFile(dataDir, {
      subscriptions: [subscription({ id: 'claude-off', enabled: false, isDefault: true }), subscription({ id: 'claude-a' })],
    });
    const read = await createSettingsStore(dataDir).read();
    expect(read.subscriptions.map((s) => [s.id, s.isDefault])).toEqual([
      ['claude-off', false],
      ['claude-a', true],
    ]);
    expect(await badCopies(dataDir)).toEqual([]);
  });

  it('merges a lastTeamByRepo patch per repo and removes null entries', async () => {
    const dataDir = await makeDataDir();
    const store = createSettingsStore(dataDir);

    await store.update({ lastTeamByRepo: { '/repo/a': team({ model: 'opus' }) } });
    const merged = await store.update({ lastTeamByRepo: { '/repo/b': team({ model: 'sonnet' }) } });

    expect(merged.lastTeamByRepo).toEqual({
      '/repo/a': team({ model: 'opus' }),
      '/repo/b': team({ model: 'sonnet' }),
    });

    const removed = await store.update({ lastTeamByRepo: { '/repo/a': null } });
    expect(removed.lastTeamByRepo).toEqual({ '/repo/b': team({ model: 'sonnet' }) });

    await expect(store.update({ lastTeamByRepo: { '/repo/c': { coordinator: {} } } })).rejects.toThrow(
      InvalidSettingsError,
    );
    await expect(store.update({ lastTeamByRepo: [] })).rejects.toThrow(InvalidSettingsError);
  });

  it('round-trips subscription ids on lastTeam and lastTeamByRepo', async () => {
    const dataDir = await makeDataDir();
    const store = createSettingsStore(dataDir);
    const withIds: Team = {
      coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto', subscriptionId: 'claude-work' },
      implementers: [
        { backend: 'opencode', maxEffort: 'high', subscriptionId: 'opencode' },
        { backend: 'claude', maxEffort: null },
      ],
    };

    await store.update({ lastTeam: withIds, lastTeamByRepo: { '/repo/a': withIds } });
    const reloaded = await createSettingsStore(dataDir).read();

    expect(reloaded.lastTeam).toEqual(withIds);
    expect(reloaded.lastTeamByRepo).toEqual({ '/repo/a': withIds });
    expect(reloaded.lastTeam?.implementers[1]).not.toHaveProperty('subscriptionId');

    await expect(
      store.update({ lastTeam: { ...withIds, coordinator: { ...withIds.coordinator, subscriptionId: '' } } }),
    ).rejects.toThrow(InvalidSettingsError);
  });

  it('preserves subscriptions when a legacy lastTeam has an ambiguous implementer identity', async () => {
    const dataDir = await makeDataDir();
    const claude = subscription({ id: 'claude-work', isDefault: true });
    const stale = {
      ...team(),
      implementers: [
        { backend: 'claude', maxEffort: 'high' },
        { backend: 'claude', subscriptionId: 'claude-work', maxEffort: 'low' },
      ],
    };
    await writeSettingsFile(dataDir, { theme: 'light', subscriptions: [claude], lastTeam: stale });
    const store = createSettingsStore(dataDir);
    expect(await store.read()).toMatchObject({ lastTeam: null, theme: 'light', subscriptions: [claude] });
    expect(await badCopies(dataDir)).toHaveLength(1);
    await expect(store.update({ lastTeam: stale })).rejects.toThrow(InvalidSettingsError);
    expect(await store.update({ theme: 'dark' })).toMatchObject({ subscriptions: [claude], theme: 'dark' });
  });
});
