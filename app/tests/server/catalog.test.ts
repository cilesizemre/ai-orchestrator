import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadCatalog } from '../../server/catalog/catalog.js';
import { scoreFor } from '../../server/catalog/ranks.js';
import { resolveDefaultAiHome, startServer, type RunningServer } from '../../server/index.js';
import { acpModeId, bestScoreWithin, cliCommand, modeFromAcpId, type Catalog } from '../../shared/catalog.js';
import type { Backend, CoordinatorBackend, CoordinatorMode, Effort, Team } from '../../shared/types.js';

const execFileAsync = promisify(execFile);
const aiHome = path.resolve(import.meta.dirname, '../../..');

function httpGetJson(port: number, reqPath: string, token: string): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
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
    req.end();
  });
}

describe('catalog', () => {
  let catalog: Catalog;
  let tempRoot: string;

  beforeAll(async () => {
    catalog = await loadCatalog(aiHome);
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-catalog-'));
  });

  afterAll(async () => {
    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('maps config/catalog.json and config/model-ranks.tsv to Catalog', async () => {
    const rawText = await fs.readFile(path.join(aiHome, 'config', 'catalog.json'), 'utf8');
    const raw = JSON.parse(rawText) as {
      efforts: Effort[];
      coordinators: Record<
        CoordinatorBackend,
        {
          default: string;
          defaultEffort: Effort;
          defaultMode: CoordinatorMode;
          modes: Record<CoordinatorMode, { acp: string; cli: string | null; label: string; description: string }>;
          models: Record<string, { id: string; efforts: Effort[] }>;
        }
      >;
      implementers: Record<Backend, { models: Record<string, { id: string; efforts?: Effort[] }> }>;
    };

    const expectedCoordinators = Object.fromEntries(Object.entries(raw.coordinators).map(([backend, coord]) => [backend, {
      defaultModel: coord.default,
      defaultEffort: coord.defaultEffort,
      defaultMode: coord.defaultMode,
      modes: Object.entries(coord.modes).map(([mode, value]) => ({ mode, acpId: value.acp, label: value.label, description: value.description })),
      models: Object.entries(coord.models).map(([alias, model]) => ({ alias, id: model.id, efforts: model.efforts })),
    }]));
    const expectedImplementers = Object.fromEntries(Object.entries(raw.implementers).map(([backend, entry]) => [backend, {
      models: Object.entries(entry.models).map(([alias, model]) => ({ alias, id: model.id, efforts: model.efforts ?? raw.efforts })),
    }]));

    expect(catalog.coordinators).toEqual(expectedCoordinators);
    expect(catalog.implementers).toEqual(expectedImplementers);
    expect(Object.keys(catalog.scores).length).toBeGreaterThan(0);
  });

  it('passes bin/ai dry runs across coordinator models and supported effort levels', async () => {
    const fakeHome = path.join(tempRoot, 'home');
    const fakeTmp = path.join(tempRoot, 'tmp');
    await fs.mkdir(fakeHome, { recursive: true });
    await fs.mkdir(fakeTmp, { recursive: true });

    const aiBin = path.join(aiHome, 'bin', 'ai');
    const backends: CoordinatorBackend[] = ['agy', 'codex'];

    for (const backend of backends) {
      const models = catalog.coordinators[backend].models;
      const validatedEfforts = new Set<string>();
      for (const model of models) {
        const efforts = model.efforts.filter((effort, index) =>
          index === model.efforts.length - 1 || !validatedEfforts.has(effort),
        );
        for (const effort of efforts) {
          validatedEfforts.add(effort);
          const { stdout } = await execFileAsync(
            aiBin,
            [
              '--coordinator',
              backend,
              '--implementor',
              'opencode:high',
              '--coordinator-model',
              model.alias,
              '--coordinator-effort',
              effort,
            ],
            {
              shell: false,
              env: {
                PATH: process.env.PATH ?? '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin',
                HOME: fakeHome,
                TMPDIR: fakeTmp,
                AI_DRY_RUN: '1',
              },
            },
          );
          expect(stdout).toContain(`env AI_COORDINATOR=${backend}`);
          expect(stdout).toContain(`env AI_COORDINATOR_MODEL=${backend === 'codex' ? model.id : `${model.id}-${effort}`}`);
          if (backend === 'codex') expect(stdout).toContain(`env AI_COORDINATOR_EFFORT=${effort}`);
        }
      }
    }
  }, 15_000);

  it('computes scores with impl lookup order', () => {
    expect(scoreFor('claude-opus-5-5', 'high', catalog.scores)).toBe(52);
    expect(scoreFor('gemini-4-neon-high', null, catalog.scores)).toBe(60);
    expect(scoreFor('qwen3.8-max', 'high', catalog.scores)).toBe(34);
    expect(scoreFor('unknown-model', 'high', catalog.scores)).toBeNull();
    expect(scoreFor('unknown-model', null, catalog.scores)).toBeNull();
  });

  it('formats cliCommand for a team', () => {
    const team: Team = {
      coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto' },
      implementers: [
        { backend: 'opencode', maxEffort: 'high' },
        { backend: 'agy', maxEffort: 'high' },
        { backend: 'claude', maxEffort: null },
      ],
    };
    expect(cliCommand(team)).toBe(
      'ai --coordinator claude --implementor opencode:high,agy:high,claude --coordinator-model opus --coordinator-effort high --coordinator-mode auto',
    );
  });

  it('parses coordinator modes in catalog order and maps between canonical keys and ACP ids', () => {
    expect(catalog.coordinators.claude.defaultMode).toBe('auto');
    expect(catalog.coordinators.agy.defaultMode).toBe('auto');
    expect(catalog.coordinators.claude.modes.map((m) => m.mode)).toEqual(['auto', 'accept-edits', 'default', 'plan']);
    expect(catalog.coordinators.agy.modes.map((m) => m.mode)).toEqual(['auto', 'accept-edits', 'default', 'plan']);

    expect(acpModeId(catalog, 'claude', 'accept-edits')).toBe('acceptEdits');
    expect(acpModeId(catalog, 'agy', 'accept-edits')).toBe('accept-edits');
    expect(acpModeId(catalog, 'claude', 'auto')).toBe('auto');
    expect(acpModeId(catalog, 'agy', 'plan')).toBe('plan');

    const partialCatalog: Catalog = {
      ...catalog,
      coordinators: {
        ...catalog.coordinators,
        claude: {
          ...catalog.coordinators.claude,
          modes: catalog.coordinators.claude.modes.filter((m) => m.mode !== 'plan'),
        },
      },
    };
    expect(acpModeId(partialCatalog, 'claude', 'plan')).toBe('plan');

    expect(modeFromAcpId(catalog, 'claude', 'acceptEdits')).toBe('accept-edits');
    expect(modeFromAcpId(catalog, 'agy', 'accept-edits')).toBe('accept-edits');
    expect(modeFromAcpId(catalog, 'agy', 'acceptEdits')).toBeNull();
    expect(modeFromAcpId(catalog, 'claude', 'bypassPermissions')).toBeNull();
    expect(modeFromAcpId(catalog, 'agy', 'bypassPermissions')).toBeNull();
  });

  it('rejects a catalog with an unknown mode key or a defaultMode not in modes', async () => {
    const baseModes = {
      auto: { acp: 'auto', cli: 'auto', label: 'Auto', description: 'Auto mode' },
    };
    const makeHome = async (name: string, claudeOverride: Record<string, unknown>): Promise<string> => {
      const dir = path.join(tempRoot, name);
      await fs.mkdir(path.join(dir, 'config'), { recursive: true });
      await fs.copyFile(path.join(aiHome, 'config', 'model-ranks.tsv'), path.join(dir, 'config', 'model-ranks.tsv'));
      await fs.writeFile(
        path.join(dir, 'config', 'catalog.json'),
        JSON.stringify({
          schema: 1,
          efforts: ['high'],
          coordinators: {
            claude: {
              default: 'opus',
              defaultEffort: 'high',
              defaultMode: 'auto',
              modes: baseModes,
              models: { opus: { id: 'claude-opus-5-5', efforts: ['high'] } },
              ...claudeOverride,
            },
            agy: {
              default: 'neon',
              defaultEffort: 'high',
              defaultMode: 'auto',
              modes: baseModes,
              models: { neon: { id: 'gemini-4-neon', efforts: ['high'] } },
            },
          },
          implementers: {
            claude: { models: {} },
            opencode: { models: {} },
            agy: { models: {} },
            deepseek: { models: {} },
          codex: { models: {} },
          },
        }),
        'utf8',
      );
      return dir;
    };

    const unknownKeyHome = await makeHome('bad-mode-key', {
      modes: {
        ...baseModes,
        bypassPermissions: { acp: 'bypassPermissions', cli: null, label: 'Bypass', description: 'All' },
      },
    });
    await expect(loadCatalog(unknownKeyHome)).rejects.toThrow(/Invalid coordinator mode claude\.bypassPermissions/);

    const missingDefaultHome = await makeHome('bad-default-mode', {
      defaultMode: 'plan',
    });
    await expect(loadCatalog(missingDefaultHome)).rejects.toThrow(/Invalid defaultMode for coordinator: claude/);
  });

  it('serves GET /api/catalog over HTTP', async () => {
    const dataDir = path.join(tempRoot, 'server-data');
    const server: RunningServer = await startServer({ dataDir, aiHome });
    try {
      const res = await httpGetJson(server.port, '/api/catalog', server.token);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(catalog);
    } finally {
      await server.close();
    }
  });

  it('resolves aiHome from getPath (login PATH) when packaged and opts.aiHome is omitted', async () => {
    const fakeHome = path.join(tempRoot, 'login-home');
    const fakeBin = path.join(tempRoot, 'login-bin');
    const dataDir = path.join(tempRoot, 'login-home-data');
    await fs.mkdir(path.join(fakeHome, 'bin'), { recursive: true });
    await fs.mkdir(path.join(fakeHome, 'config'), { recursive: true });
    await fs.mkdir(fakeBin, { recursive: true });
    await fs.writeFile(path.join(fakeHome, 'bin', 'impl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await fs.chmod(path.join(fakeHome, 'bin', 'impl'), 0o755);
    await fs.symlink(path.join(fakeHome, 'bin', 'impl'), path.join(fakeBin, 'impl'));
    await fs.copyFile(path.join(aiHome, 'config', 'model-ranks.tsv'), path.join(fakeHome, 'config', 'model-ranks.tsv'));
    await fs.writeFile(
      path.join(fakeHome, 'config', 'catalog.json'),
      JSON.stringify({
        schema: 1,
        efforts: ['low', 'high'],
        coordinators: {
          claude: {
            default: 'opus',
            defaultEffort: 'high',
            defaultMode: 'auto',
            modes: { auto: { acp: 'auto', cli: 'auto', label: 'Auto', description: 'Auto' } },
            models: { opus: { id: 'login-path-opus', efforts: ['high'] } },
          },
          agy: {
            default: 'neon',
            defaultEffort: 'high',
            defaultMode: 'auto',
            modes: { auto: { acp: 'auto', cli: 'auto', label: 'Auto', description: 'Auto' } },
            models: { neon: { id: 'login-path-neon', efforts: ['high'] } },
          },
          codex: {
            default: 'sol',
            defaultEffort: 'high',
            defaultMode: 'auto',
            modes: { auto: { acp: 'agent', cli: 'auto', label: 'Auto review', description: 'Auto review' } },
            models: { sol: { id: 'login-path-sol', efforts: ['high'] } },
          },
        },
        implementers: {
          claude: { models: {} },
          opencode: { models: {} },
          agy: { models: {} },
          deepseek: { models: {} },
          codex: { models: {} },
        },
      }),
      'utf8',
    );

    const server: RunningServer = await startServer({
      dataDir,
      isPackaged: true,
      getPath: async () => fakeBin,
      baseEnv: {},
    });
    try {
      expect(server.aiHome).toBe(await fs.realpath(fakeHome));
      const res = await httpGetJson(server.port, '/api/catalog', server.token);
      expect(res.status).toBe(200);
      const body = res.body as Catalog;
      expect(body.coordinators.claude.models[0]?.id).toBe('login-path-opus');
    } finally {
      await server.close();
    }
  });

  it('prefers the local repo over getPath (login PATH) in non-packaged builds', async () => {
    const fakeHome = path.join(tempRoot, 'dev-path-home');
    const fakeBin = path.join(tempRoot, 'dev-path-bin');
    const dataDir = path.join(tempRoot, 'dev-path-data');
    await fs.mkdir(path.join(fakeHome, 'bin'), { recursive: true });
    await fs.mkdir(path.join(fakeHome, 'config'), { recursive: true });
    await fs.mkdir(fakeBin, { recursive: true });
    await fs.writeFile(path.join(fakeHome, 'bin', 'impl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await fs.chmod(path.join(fakeHome, 'bin', 'impl'), 0o755);
    await fs.symlink(path.join(fakeHome, 'bin', 'impl'), path.join(fakeBin, 'impl'));
    await fs.copyFile(path.join(aiHome, 'config', 'model-ranks.tsv'), path.join(fakeHome, 'config', 'model-ranks.tsv'));
    await fs.writeFile(
      path.join(fakeHome, 'config', 'catalog.json'),
      JSON.stringify({
        schema: 1,
        efforts: ['low', 'high'],
        coordinators: {
          claude: {
            default: 'opus',
            defaultEffort: 'high',
            defaultMode: 'auto',
            modes: { auto: { acp: 'auto', cli: 'auto', label: 'Auto', description: 'Auto' } },
            models: { opus: { id: 'login-path-opus', efforts: ['high'] } },
          },
          agy: {
            default: 'neon',
            defaultEffort: 'high',
            defaultMode: 'auto',
            modes: { auto: { acp: 'auto', cli: 'auto', label: 'Auto', description: 'Auto' } },
            models: { neon: { id: 'login-path-neon', efforts: ['high'] } },
          },
          codex: {
            default: 'sol',
            defaultEffort: 'high',
            defaultMode: 'auto',
            modes: { auto: { acp: 'agent', cli: 'auto', label: 'Auto review', description: 'Auto review' } },
            models: { sol: { id: 'login-path-sol', efforts: ['high'] } },
          },
        },
        implementers: {
          claude: { models: {} },
          opencode: { models: {} },
          agy: { models: {} },
          deepseek: { models: {} },
          codex: { models: {} },
        },
      }),
      'utf8',
    );

    const server: RunningServer = await startServer({
      dataDir,
      getPath: async () => fakeBin,
      baseEnv: {},
    });
    try {
      expect(server.aiHome).toBe(aiHome);
      const res = await httpGetJson(server.port, '/api/catalog', server.token);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(catalog);
    } finally {
      await server.close();
    }
  });

  it('resolveDefaultAiHome honors AI_ORCHESTRATOR_HOME, worktree preference, PATH fallback, and isPackaged', async () => {
    const mainRepo = path.join(tempRoot, 'resolve-main');
    const worktreeRepo = path.join(tempRoot, 'resolve-worktree');
    const envRepo = path.join(tempRoot, 'resolve-env');
    const fakeBin = path.join(tempRoot, 'resolve-bin');
    const worktreeModuleDir = path.join(worktreeRepo, 'app', 'dist', 'server');
    const isolatedModuleDir = path.join(tempRoot, 'isolated', 'app', 'dist', 'server');

    await fs.mkdir(path.join(mainRepo, 'bin'), { recursive: true });
    await fs.mkdir(path.join(mainRepo, 'config'), { recursive: true });
    await fs.mkdir(path.join(worktreeRepo, 'config'), { recursive: true });
    await fs.mkdir(path.join(envRepo, 'config'), { recursive: true });
    await fs.mkdir(fakeBin, { recursive: true });
    await fs.mkdir(worktreeModuleDir, { recursive: true });
    await fs.mkdir(isolatedModuleDir, { recursive: true });

    await fs.writeFile(path.join(mainRepo, 'bin', 'impl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await fs.chmod(path.join(mainRepo, 'bin', 'impl'), 0o755);
    await fs.symlink(path.join(mainRepo, 'bin', 'impl'), path.join(fakeBin, 'impl'));
    await fs.writeFile(path.join(mainRepo, 'config', 'catalog.json'), '{}', 'utf8');
    await fs.writeFile(path.join(worktreeRepo, 'config', 'catalog.json'), '{}', 'utf8');
    await fs.writeFile(path.join(envRepo, 'config', 'catalog.json'), '{}', 'utf8');

    const realMainRepo = await fs.realpath(mainRepo);

    expect(
      resolveDefaultAiHome(fakeBin, { AI_ORCHESTRATOR_HOME: envRepo }, { isPackaged: false, moduleDir: worktreeModuleDir }),
    ).toBe(envRepo);
    expect(
      resolveDefaultAiHome(fakeBin, { AI_ORCHESTRATOR_HOME: envRepo }, { isPackaged: true, moduleDir: worktreeModuleDir }),
    ).toBe(envRepo);
    expect(
      resolveDefaultAiHome(fakeBin, {}, { isPackaged: false, moduleDir: worktreeModuleDir }),
    ).toBe(worktreeRepo);
    expect(
      resolveDefaultAiHome(fakeBin, {}, { isPackaged: false, moduleDir: isolatedModuleDir }),
    ).toBe(realMainRepo);
    expect(
      resolveDefaultAiHome(fakeBin, {}, { isPackaged: true, moduleDir: worktreeModuleDir }),
    ).toBe(realMainRepo);
  });
});

describe('bestScoreWithin', () => {
  const scores = { 'gemini-4-neon-high': 60, 'gemini-4-neon-xhigh': 62, 'gemini-4-neon-low': 44, 'glm-5.3': 32, 'glm-5.3-low': 23, 'minimax-m3': 19 };
  it('takes the best variant at or below the limit', () => {
    expect(bestScoreWithin('gemini-4-neon', 'high', scores)).toBe(60);
    expect(bestScoreWithin('gemini-4-neon', null, scores)).toBe(62);
    expect(bestScoreWithin('gemini-4-neon', 'low', scores)).toBe(44);
  });
  it('uses the bare row only at max or when the model has no variant rows', () => {
    expect(bestScoreWithin('opencode-go/glm-5.3', 'low', scores)).toBe(23);
    expect(bestScoreWithin('opencode-go/glm-5.3', 'high', scores)).toBe(23);
    expect(bestScoreWithin('opencode-go/glm-5.3', null, scores)).toBe(32);
    expect(bestScoreWithin('minimax-m3', 'medium', scores)).toBe(19);
    expect(bestScoreWithin('unknown-model', null, scores)).toBeNull();
  });
});
