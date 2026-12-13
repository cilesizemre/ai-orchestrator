import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { adapterBootstrapArgs, buildLaunch, unpackAsarPath } from '../../server/acp/launchers.js';
import { createSettingsStore } from '../../server/settings/settingsStore.js';
import { parseClientCommand } from '../../server/ws.js';
import { cliTeamArgs } from '../../shared/catalog.js';
import type { Checkout, Subscription, Team } from '../../shared/types.js';

const aiHome = path.resolve(import.meta.dirname, '../../..');
const checkout: Checkout = { kind: 'current', path: '/tmp/test-repo', branch: 'main' };
const homeDir = '/Users/tester';

function subscription(overrides: Partial<Subscription> = {}): Subscription {
  return {
    id: 'claude',
    name: 'Claude',
    backend: 'claude',
    enabled: true,
    isDefault: true,
    configDir: null,
    preLaunchCommand: null,
    env: {},
    models: null,
    showQuota: true,
    ...overrides,
  };
}

const personal = subscription({ name: 'Claude · Personal', configDir: '~/.claude-personal' });
const agy = subscription({ id: 'agy', name: 'Antigravity', backend: 'agy' });
const codex = subscription({ id: 'codex', name: 'Codex · ChatGPT', backend: 'codex' });

describe('buildLaunch', () => {
  it('rejects a standalone Claude coordinator or implementer before any fake or real launch', () => {
    const context = { checkout, aiHome, homeDir, path: '/usr/bin:/bin', baseEnv: { AI_ORCHESTRATOR_FAKE_AGENT: 'unused' } };
    const agyCoordinator = { backend: 'agy', model: 'neon', effort: 'high', mode: 'auto' } as const;
    const claudeCoordinator = { ...agyCoordinator, backend: 'claude', model: 'opus' } as const;
    const legacyTeams: Team[] = [
      { coordinator: claudeCoordinator, implementers: [] },
      { coordinator: agyCoordinator, implementers: [{ backend: 'claude', maxEffort: null }] },
    ];

    for (const team of legacyTeams) {
      expect(() => buildLaunch({ ...context, team, subscription: team.coordinator.backend === 'claude' ? personal : agy }))
        .toThrow('This release supports Codex and Antigravity coordinators');
      const payload = { type: 'session.create', requestId: 'new', repo: checkout.path, choice: { kind: 'current' }, prompt: 'Review code', team };
      expect(parseClientCommand(JSON.stringify(payload))).not.toHaveProperty('command');
    }
  });

  it('carries a fixed-effort allowance through session creation, settings and the launcher environment', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-fixed-'));
    try {
      const team: Team = {
        coordinator: { backend: 'agy', model: 'neon', effort: 'high', mode: 'auto' },
        implementers: [{ backend: 'opencode', maxEffort: 'high', allowFixed: true }, { backend: 'agy', maxEffort: null }],
      };
      const payload = { type: 'session.create', requestId: 'new', repo: checkout.path, choice: { kind: 'current' }, prompt: 'Review code', team };
      const parsed = parseClientCommand(JSON.stringify(payload));
      if (!('command' in parsed) || parsed.command.type !== 'session.create') throw new Error('Invalid session command');
      const store = createSettingsStore(dataDir);
      await store.update({ lastTeam: parsed.command.team });
      const restored = (await store.read()).lastTeam;
      if (!restored) throw new Error('Missing saved team');
      expect(restored).toEqual(team);
      await expect(store.update({ lastTeam: { ...team, implementers: [{ backend: 'agy', maxEffort: 'high', allowFixed: 'true' }] } }))
        .rejects.toThrow('Invalid implementer allowFixed');
      const spec = buildLaunch({ team: restored, checkout, aiHome, subscription: agy, homeDir: dataDir, path: '/usr/bin:/bin', baseEnv: {} });
      expect(spec.env.AI_IMPL_CHAIN).toBe('opencode,agy');
      expect(spec.env.AI_IMPL_LIMITS).toBe('opencode:high+fixed');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('projects ordered named routes to Codex and keeps the route envelope free of account settings', () => {
    const selected = subscription({
      ...codex,
      id: 'codex-work',
      env: { CODEX_HOME: '~/Codex Work', ACCOUNT_SECRET: 'launcher-fixture-key', AI_ORCHESTRATOR_DATA_DIR: '/untrusted/settings' },
    });
    const team: Team = {
      coordinator: { backend: 'codex', subscriptionId: 'codex-work', model: 'sol', effort: 'high', mode: 'default' },
      implementers: [
        { backend: 'codex', subscriptionId: 'codex-work', maxEffort: 'medium', allowFixed: true },
        { backend: 'deepseek', maxEffort: 'high' },
        { backend: 'codex', subscriptionId: 'codex-fallback', maxEffort: null },
      ],
    };
    expect(cliTeamArgs(team)).toEqual([
      '--coordinator', 'codex', '--coordinator-subscription', 'codex-work',
      '--implementor', 'codex@codex-work:medium+fixed,deepseek:high,codex@codex-fallback',
      '--coordinator-model', 'sol', '--coordinator-effort', 'high', '--coordinator-mode', 'default',
    ]);
    const spec = buildLaunch({
      team, checkout, aiHome, subscription: selected, homeDir, path: '/usr/bin:/bin',
      baseEnv: { HOME: homeDir, CODEX_HOME: '/ambient-codex', AI_ORCHESTRATOR_DATA_DIR: '/secure/settings', AI_IMPL_ROUTES_JSON: 'stale' },
    });
    const wire = spec.env.AI_IMPL_ROUTES_JSON!;
    expect(JSON.parse(wire)).toEqual({
      schema: 1,
      routes: [
        { backend: 'codex', subscriptionId: 'codex-work', maxEffort: 'medium', allowFixed: true },
        { backend: 'deepseek', subscriptionId: null, maxEffort: 'high', allowFixed: false },
        { backend: 'codex', subscriptionId: 'codex-fallback', maxEffort: null, allowFixed: false },
      ],
    });
    expect(wire).not.toContain('launcher-fixture-key');
    const accountEnv = {
      AI_COORDINATOR_SUBSCRIPTION_ID: 'codex-work',
      AI_IMPL_ROUTES_JSON: wire,
      AI_IMPL_CHAIN: 'codex,deepseek',
      AI_IMPL_LIMITS: 'deepseek:high',
      AI_ORCHESTRATOR_DATA_DIR: '/secure/settings',
      CODEX_HOME: path.join(homeDir, 'Codex Work'),
    };
    expect(spec.env).toMatchObject(accountEnv);
    expect(JSON.parse(spec.env.CODEX_CONFIG!)).toMatchObject({
      forced_login_method: 'chatgpt',
      shell_environment_policy: { inherit: 'core', set: accountEnv },
    });
    expect(spec.env.INITIAL_AGENT_MODE).toBe('read-only');
  });

  it('clears stale account identity and route JSON from a legacy launch', () => {
    const spec = buildLaunch({
      team: {
        coordinator: { backend: 'agy', model: 'neon', effort: 'high', mode: 'auto' },
        implementers: [{ backend: 'deepseek', maxEffort: 'medium' }],
      },
      checkout, aiHome, subscription: agy, homeDir, path: '/usr/bin:/bin',
      baseEnv: { AI_COORDINATOR_SUBSCRIPTION_ID: 'stale', AI_IMPL_ROUTES_JSON: 'stale' },
    });
    expect(spec.env.AI_COORDINATOR_SUBSCRIPTION_ID).toBeUndefined();
    expect(spec.env.AI_IMPL_ROUTES_JSON).toBeUndefined();
    expect(spec.env.AI_IMPL_CHAIN).toBe('deepseek');
    expect(spec.env.AI_IMPL_LIMITS).toBe('deepseek:medium');
  });

  it.each(['codex', 'agy'] as const)('gives a %s coordinator the packaged Codex implementer runtime', (backend) => {
    const spec = buildLaunch({
      team: {
        coordinator: { backend, model: backend === 'codex' ? 'sol' : 'neon', effort: 'high', mode: 'auto' },
        implementers: [{ backend: 'codex', maxEffort: 'high' }],
      },
      checkout, aiHome, subscription: backend === 'codex' ? codex : agy, homeDir, path: '/usr/bin:/bin',
      baseEnv: { HOME: '/Users/tester', CODEX_HOME: '/Users/tester/.codex', CODEX_BIN: '/wrong/global-codex' },
    });
    expect(fs.existsSync(spec.env.CODEX_BIN!)).toBe(true);
    expect(spec.env.CODEX_BIN).toContain('@openai/codex-');
    expect(spec.env.CODEX_HOME).toBe('/Users/tester/.codex');
    expect(spec.env.AI_IMPL_CHAIN).toBe('codex');
    expect(spec.env.PATH?.split(path.delimiter)[0]).toBe(path.join(aiHome, 'bin'));
  });

  it('uses the packaged Codex runtime and native default ChatGPT home while excluding API auth overrides', () => {
    const spec = buildLaunch({
      team: { coordinator: { backend: 'codex', subscriptionId: 'codex', model: 'sol', effort: 'high', mode: 'auto' }, implementers: [{ backend: 'codex', maxEffort: 'high' }] },
      checkout, aiHome, subscription: codex, homeDir, path: '/usr/bin:/bin',
      baseEnv: {
        HOME: '/Users/tester', CODEX_HOME: '/other/ambient-account',
        OPENAI_API_KEY: 'do-not-use', CODEX_API_KEY: 'do-not-use', OPENAI_BASE_URL: 'https://example.invalid',
        CODEX_PATH: '/wrong/codex', MODEL_PROVIDER: 'wrong', CODEX_CONFIG: '{"model_provider":"wrong"}',
        DEFAULT_AUTH_REQUEST: '{"type":"apiKey","apiKey":"do-not-use"}',
      },
      planPath: '/tmp/session-plan.json',
    });
    expect(spec.command).toBe(process.execPath);
    expect(spec.args[2]).toContain('@agentclientprotocol/codex-acp/dist/index.js');
    expect(fs.existsSync(spec.args[2]!)).toBe(true);
    expect(fs.existsSync(spec.env.CODEX_PATH!)).toBe(true);
    expect(spec.env.CODEX_PATH).toContain('@openai/codex-');
    expect(spec.env.CODEX_HOME).toBe('/Users/tester/.codex');
    expect(spec.env.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(spec.env.OPENAI_API_KEY).toBeUndefined();
    expect(spec.env.CODEX_API_KEY).toBeUndefined();
    expect(spec.env.OPENAI_BASE_URL).toBeUndefined();
    expect(spec.env.DEFAULT_AUTH_REQUEST).toBeUndefined();
    expect(spec.env.MODEL_PROVIDER).toBe('openai');
    expect(spec.env.INITIAL_AGENT_MODE).toBe('read-only');
    expect(spec.env.AI_COORDINATOR_MODEL).toBe('gpt-6.2-sol');
    expect(spec.env.AI_COORDINATOR_EFFORT).toBe('high');
    expect(JSON.parse(spec.env.CODEX_CONFIG!)).toMatchObject({
      forced_login_method: 'chatgpt', model_provider: 'openai',
      shell_environment_policy: { set: { CODEX_HOME: '/Users/tester/.codex', AI_COORDINATOR: 'codex', AI_COORDINATOR_MODEL: 'gpt-6.2-sol', AI_COORDINATOR_EFFORT: 'high', AI_IMPL_CHAIN: 'codex', AI_IMPL_LIMITS: 'codex:high', AI_PLAN_FILE: '/tmp/session-plan.json' } },
    });
  });

  it('carries selected Codex subscription env into tool shells with managed routing and auth protected', () => {
    const selected = subscription({
      ...codex,
      id: 'codex-work',
      env: {
        CODEX_HOME: '/Users/tester/.codex-work',
        PROJECT_FLAG: 'work-project',
        PATH: '/custom/bin:/usr/bin',
        OPENAI_API_KEY: 'subscription-api-key',
        CODEX_API_KEY: 'subscription-codex-key',
        CODEX_CONFIG: '{"model_provider":"wrong"}',
        MODEL_PROVIDER: 'wrong',
        AI_COORDINATOR: 'wrong',
        CODEX_BIN: '/wrong/subscription-codex',
      },
    });
    const spec = buildLaunch({
      team: { coordinator: { backend: 'codex', model: 'sol', effort: 'high', mode: 'auto', subscriptionId: selected.id }, implementers: [{ backend: 'codex', maxEffort: 'high' }] },
      checkout, aiHome, subscription: selected, homeDir, path: '/usr/bin:/bin',
      baseEnv: { HOME: homeDir, CODEX_HOME: '/wrong/ambient-account', OPENAI_API_KEY: 'ambient-api-key' },
    });
    expect(spec.env.CODEX_HOME).toBe(selected.env.CODEX_HOME);
    expect(spec.env.PROJECT_FLAG).toBe('work-project');
    expect(spec.env.OPENAI_API_KEY).toBeUndefined();
    expect(spec.env.CODEX_API_KEY).toBeUndefined();
    const config = JSON.parse(spec.env.CODEX_CONFIG!);
    expect(config).toMatchObject({ forced_login_method: 'chatgpt', model_provider: 'openai' });
    expect(config.shell_environment_policy.set).toMatchObject({
      HOME: homeDir,
      CODEX_HOME: selected.env.CODEX_HOME,
      PROJECT_FLAG: 'work-project',
      AI_COORDINATOR: 'codex',
      PATH: `${path.join(aiHome, 'bin')}:/custom/bin:/usr/bin`,
      CODEX_BIN: spec.env.CODEX_BIN,
    });
    for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_CONFIG', 'MODEL_PROVIDER']) {
      expect(config.shell_environment_policy.set[key]).toBeUndefined();
    }
  });

  it('builds an agy launch spec using agy acp without ELECTRON_RUN_AS_NODE or CLAUDE_CONFIG_DIR', () => {
    const team: Team = {
      coordinator: { backend: 'agy', model: 'neon', effort: 'high', mode: 'auto' },
      implementers: [
        { backend: 'deepseek', maxEffort: null },
        { backend: 'opencode', maxEffort: null },
      ],
    };

    const spec = buildLaunch({
      team,
      checkout,
      aiHome,
      subscription: agy,
      homeDir,
      path: '/Users/tester/.local/bin:/usr/bin',
      baseEnv: {
        HOME: '/Users/tester',
        ELECTRON_RUN_AS_NODE: '1',
      },
    });

    expect(spec.command).toBe('agy');
    expect(spec.args).toEqual(['acp']);
    expect(spec.cwd).toBe('/tmp/test-repo');
    expect(spec.env.PATH).toBe(`${path.join(aiHome, 'bin')}:/Users/tester/.local/bin:/usr/bin`);
    expect(spec.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(spec.env.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(spec.env.AI_COORDINATOR).toBe('agy');
    expect(spec.env.AI_COORDINATOR_MODEL).toBe('gemini-4-neon-high');
    expect(spec.env.AI_IMPL_CHAIN).toBe('deepseek,opencode');
    expect(spec.env.AI_IMPL_LIMITS).toBe('');
  });

  it('overrides any backend launch with the fake agent when AI_ORCHESTRATOR_FAKE_AGENT is set', () => {
    const scenarioPath = path.resolve(import.meta.dirname, '../fake-agent/scenarios/hello.json');
    const team: Team = {
      coordinator: { backend: 'agy', model: 'carbon', effort: 'medium', mode: 'auto' },
      implementers: [{ backend: 'opencode', maxEffort: 'medium' }],
    };

    const spec = buildLaunch({
      team,
      checkout,
      aiHome,
      subscription: agy,
      homeDir,
      path: '/usr/bin:/bin',
      baseEnv: {
        HOME: '/Users/tester',
        AI_ORCHESTRATOR_FAKE_AGENT: scenarioPath,
      },
    });

    expect(spec.command).toBe(process.execPath);
    expect(spec.args).toHaveLength(4);
    expect(spec.args[2]?.endsWith(path.join('tests', 'fake-agent', 'fakeAgent.ts'))).toBe(true);
    expect(spec.args[3]).toBe(scenarioPath);
    expect(spec.env.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(spec.env.AI_COORDINATOR).toBe('agy');
    expect(spec.env.AI_COORDINATOR_MODEL).toBe('gemini-4-carbon-medium');
    expect(spec.env.AI_IMPL_CHAIN).toBe('opencode');
    expect(spec.env.AI_IMPL_LIMITS).toBe('opencode:medium');
  });

  it('sets AI_PLAN_FILE from planPath for every launch kind', () => {
    const scenarioPath = path.resolve(import.meta.dirname, '../fake-agent/scenarios/hello.json');
    const baseEnvs: NodeJS.ProcessEnv[] = [
      { HOME: '/Users/tester' },
      { HOME: '/Users/tester', AI_ORCHESTRATOR_FAKE_AGENT: scenarioPath },
    ];
    for (const backend of ['codex', 'agy'] as const) {
      for (const baseEnv of baseEnvs) {
        const spec = buildLaunch({
          team: {
            coordinator: { backend, model: backend === 'codex' ? 'sol' : 'neon', effort: 'high', mode: 'auto' },
            implementers: [{ backend: 'opencode', maxEffort: null }],
          },
          checkout,
          aiHome,
          subscription: backend === 'codex' ? codex : agy,
          homeDir,
          path: '/usr/bin',
          baseEnv: { ...baseEnv, AI_PLAN_FILE: '/stale/plan.json' },
          planPath: '/data/sessions/s1/plan.json',
        });
        expect(spec.env.AI_PLAN_FILE).toBe('/data/sessions/s1/plan.json');
      }
    }
  });

  it('drops an inherited AI_PLAN_FILE when no planPath is given', () => {
    const spec = buildLaunch({
      team: {
        coordinator: { backend: 'agy', model: 'neon', effort: 'high', mode: 'auto' },
        implementers: [],
      },
      checkout,
      aiHome,
      subscription: agy,
      homeDir,
      path: '/usr/bin',
      baseEnv: { HOME: '/Users/tester', AI_PLAN_FILE: '/stale/plan.json' },
    });
    expect(spec.env.AI_PLAN_FILE).toBeUndefined();
    expect('AI_PLAN_FILE' in spec.env).toBe(false);
  });

  it('drops ANTHROPIC_API_KEY from the base env for Antigravity', () => {
    const spec = buildLaunch({
      team: { coordinator: { backend: 'agy', model: 'neon', effort: 'high', mode: 'auto' }, implementers: [] },
      checkout,
      aiHome,
      subscription: agy,
      homeDir,
      path: '/usr/bin',
      baseEnv: { HOME: homeDir, ANTHROPIC_API_KEY: 'ambient-key', ANTHROPIC_BASE_URL: 'https://example.invalid' },
    });
    expect(spec.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(spec.env.ANTHROPIC_BASE_URL).toBeUndefined();
  });

  it.each([
    ['node', process.execPath],
    ['electron', String(createRequire(import.meta.url)('electron'))],
  ])('starts the adapter through a bootstrap that hides ELECTRON_RUN_AS_NODE from grandchildren (%s)', (_name, runtime) => {
    const spec = buildLaunch({
      team: { coordinator: { backend: 'codex', model: 'sol', effort: 'high', mode: 'auto' }, implementers: [] },
      checkout,
      aiHome,
      subscription: codex,
      homeDir,
      path: '/usr/bin:/bin',
      baseEnv: { HOME: homeDir },
    });
    expect(spec.env.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(spec.args.slice(0, 2)).toEqual(adapterBootstrapArgs('entry').slice(0, 2));

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-bootstrap-'));
    try {
      const entry = path.join(dir, 'entry.mjs');
      fs.writeFileSync(
        entry,
        [
          "import { execFileSync } from 'node:child_process';",
          'const grandchild = execFileSync("/bin/sh", ["-c", "printf %s \\"${ELECTRON_RUN_AS_NODE-unset}\\""]).toString();',
          'process.stdout.write(JSON.stringify({ argv: process.argv.slice(1), self: process.env.ELECTRON_RUN_AS_NODE ?? "unset", grandchild }));',
        ].join('\n'),
      );
      const result = spawnSync(runtime, [...spec.args.slice(0, 2), entry, 'scenario.json', '--flag'], {
        env: spec.env,
        encoding: 'utf8',
      });
      expect(result.stderr).toBe('');
      expect(JSON.parse(result.stdout)).toEqual({
        argv: [entry, 'scenario.json', '--flag'],
        self: 'unset',
        grandchild: 'unset',
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rewrites app.asar paths to app.asar.unpacked and leaves other paths unchanged', () => {
    const asarEntry = path.join(
      '/Applications',
      'ai-orchestrator.app',
      'Contents',
      'Resources',
      'app.asar',
      'node_modules',
      '@agentclientprotocol',
      'claude-agent-acp',
      'dist',
      'index.js',
    );
    const expected = path.join(
      '/Applications',
      'ai-orchestrator.app',
      'Contents',
      'Resources',
      'app.asar.unpacked',
      'node_modules',
      '@agentclientprotocol',
      'claude-agent-acp',
      'dist',
      'index.js',
    );
    expect(unpackAsarPath(asarEntry)).toBe(expected);
    expect(unpackAsarPath('/tmp/dev/node_modules/pkg/index.js')).toBe('/tmp/dev/node_modules/pkg/index.js');
  });
});
