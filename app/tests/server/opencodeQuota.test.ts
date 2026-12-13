import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Subscription } from '../../shared/types.js';
import { parseOpencodeGoLimits, readOpencodeQuota } from '../../server/quota/opencodeQuota.js';

const RESETS_AT = 1796121231551;
const QUOTA = {
  data: {
    go: {
      rolling: { percent: 0, limited: false, resetsAt: RESETS_AT },
      weekly: { percent: 96, limited: true, resetsAt: '2026-12-07T00:00:00.000Z' },
      monthly: { percent: 50, limited: false, resetsAt: null },
    },
  },
};

describe('parseOpencodeGoLimits', () => {
  it('reads the three Go windows, remaining percentage, and reset times', () => {
    expect(parseOpencodeGoLimits(QUOTA)).toEqual([
      { key: 'rolling', label: '5h', leftPct: 100, reset: new Date(RESETS_AT).toISOString() },
      { key: 'weekly', label: 'weekly', leftPct: 0, reset: '2026-12-07T00:00:00.000Z' },
      { key: 'monthly', label: 'monthly', leftPct: 50, reset: null },
    ]);
  });

  it('leaves malformed or missing windows unknown when another window is available', () => {
    expect(parseOpencodeGoLimits({
      data: { go: {
        rolling: { percent: 129, limited: true, resetsAt: 9e20 },
        monthly: { percent: 100, limited: false, resetsAt: 'unknown' },
      } },
    })).toEqual([
      { key: 'rolling', label: '5h', leftPct: null, reset: null },
      { key: 'weekly', label: 'weekly', leftPct: null, reset: null },
      { key: 'monthly', label: 'monthly', leftPct: 0, reset: null },
    ]);
  });

  it.each([
    null,
    { data: { go: null } },
    { data: { go: { rolling: { percent: '12' }, weekly: { percent: -2 } } } },
  ])('does not infer a quota from %j', (value) => {
    expect(parseOpencodeGoLimits(value)).toEqual([]);
  });
});

describe('readOpencodeQuota', () => {
  const dirs: string[] = [];
  const subscription: Subscription = {
    id: 'open-go',
    name: 'OpenCode Go',
    backend: 'opencode',
    enabled: true,
    showQuota: true,
    isDefault: true,
    configDir: null,
    preLaunchCommand: null,
    env: { XDG_DATA_HOME: '/accounts/work' },
    models: null,
  };

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function fakeOpencode(body: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-opencode-quota-'));
    dirs.push(dir);
    const binary = path.join(dir, 'opencode');
    await fs.writeFile(binary, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return binary;
  }

  it('calls the standalone CLI with the selected subscription environment', async () => {
    const binary = await fakeOpencode(`
test "$#" = 4 && test "$*" = 'api --standalone GET /api/experimental/usage/limits' || exit 2
test "$PATH" = /selected/bin && test "$XDG_DATA_HOME" = /accounts/work || exit 3
test -z "$OPENCODE_API_KEY" && test -z "$OPENAI_API_KEY" || exit 4
test "$OPENCODE_DISABLE_PROJECT_CONFIG" = 1 && test "$OPENCODE_DISABLE_AUTOUPDATE" = 1 || exit 5
printf '%s\n' '${JSON.stringify(QUOTA)}'
`);
    expect(await readOpencodeQuota({
      subscription,
      baseEnv: {
        AI_ORCHESTRATOR_OPENCODE_QUOTA_BIN: binary,
        OPENAI_API_KEY: 'fixture-ambient',
        OPENCODE_API_KEY: 'fixture-ambient',
        XDG_DATA_HOME: '/accounts/ambient',
        OPENCODE_DISABLE_PROJECT_CONFIG: '0',
      },
      getPath: async () => '/selected/bin',
    })).toEqual({ rows: parseOpencodeGoLimits(QUOTA), error: null });
  });

  it('does not expose private subprocess output or report partial stdout on failure', async () => {
    const binary = await fakeOpencode(`
printf '%s\n' '${JSON.stringify(QUOTA)}'
printf '%s\n' 'private-error' >&2
exit 1
`);
    expect(await readOpencodeQuota({
      subscription,
      baseEnv: { AI_ORCHESTRATOR_OPENCODE_QUOTA_BIN: binary },
      getPath: async () => '/bin',
    })).toEqual({ rows: [], error: 'OpenCode Go limits unavailable; check OpenCode login and connectivity' });
  });

  it('uses the selected home-relative data directory without an ambient database override', async () => {
    const binary = await fakeOpencode([
      'test "$XDG_DATA_HOME" = "/fixture/home/profiles/go work" || exit 2',
      'test -z "${OPENCODE_DB+x}" || exit 3',
      "printf '%s\\n' '" + JSON.stringify(QUOTA) + "'",
    ].join('\n'));
    const options = {
      baseEnv: {
        HOME: '/fixture/home', AI_ORCHESTRATOR_OPENCODE_QUOTA_BIN: binary,
        XDG_DATA_HOME: '/fixture/other', OPENCODE_DB: '/fixture/other/opencode.db',
      },
      getPath: async () => '/bin',
    };
    expect(await readOpencodeQuota({
      ...options, subscription: { ...subscription, env: { XDG_DATA_HOME: '~/profiles/go work' } },
    })).toEqual({ rows: parseOpencodeGoLimits(QUOTA), error: null });
    expect(await readOpencodeQuota({
      ...options, subscription: { ...subscription, env: { XDG_DATA_HOME: 'relative/profile' } },
    })).toMatchObject({ rows: [], error: expect.any(String) });
  });

  it('reads the built-in native account home instead of the ambient database or data root', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-opencode-default-'));
    dirs.push(home);
    const nativeDir = path.join(home, '.local', 'share');
    const ambientDir = path.join(home, 'ambient-account');
    await fs.mkdir(nativeDir, { recursive: true });
    await fs.mkdir(ambientDir, { recursive: true });
    await fs.writeFile(path.join(nativeDir, 'fixture-usage'), JSON.stringify(QUOTA));
    await fs.writeFile(path.join(ambientDir, 'fixture-usage'), JSON.stringify({
      data: { go: { weekly: { percent: 10 } } },
    }));
    const binary = await fakeOpencode([
      'test -z "${OPENCODE_DB+x}" || exit 2',
      'exec /bin/cat "$XDG_DATA_HOME/fixture-usage"',
    ].join('\n'));
    expect(await readOpencodeQuota({
      subscription: { ...subscription, id: 'opencode', env: {} },
      baseEnv: {
        HOME: home, AI_ORCHESTRATOR_OPENCODE_QUOTA_BIN: binary,
        XDG_DATA_HOME: ambientDir, OPENCODE_DB: path.join(ambientDir, 'opencode.db'),
      },
      getPath: async () => '/usr/bin:/bin',
    })).toEqual({ rows: parseOpencodeGoLimits(QUOTA), error: null });
  });

  it('requires an explicit data directory for a custom native Go account', async () => {
    const getPath = vi.fn(async () => '/bin');
    expect(await readOpencodeQuota({
      subscription: { ...subscription, env: {} },
      baseEnv: { XDG_DATA_HOME: '/ambient-account', OPENCODE_DB: '/ambient-account/opencode.db' },
      getPath,
    })).toEqual({ rows: [], error: 'OpenCode Go limits unavailable; set XDG_DATA_HOME for this subscription' });
    expect(getPath).not.toHaveBeenCalled();
  });

  it('reads a configured Go key from the official usage endpoint without launching the CLI', async () => {
    const fetchUsage = vi.fn<typeof fetch>(async () => Response.json({
      usage: {
        rolling: { percent: 0, status: 'ok', resetsAt: '2026-12-02T00:00:00.000Z' },
        weekly: { percent: 99, status: 'rate-limited', resetsAt: '2026-12-07T00:00:00.000Z' },
        monthly: { percent: 50, status: 'ok', resetsAt: '2026-12-24T00:00:00.000Z' },
      },
    }));
    const getPath = vi.fn(async () => '/bin');
    expect(await readOpencodeQuota({
      subscription: { ...subscription, env: { OPENCODE_API_KEY: 'fixture-selected' } },
      baseEnv: { OPENCODE_API_KEY: 'fixture-ambient' },
      fetchUsage,
      getPath,
    })).toEqual({
      rows: [
        { key: 'rolling', label: '5h', leftPct: 100, reset: '2026-12-02T00:00:00.000Z' },
        { key: 'weekly', label: 'weekly', leftPct: 0, reset: '2026-12-07T00:00:00.000Z' },
        { key: 'monthly', label: 'monthly', leftPct: 50, reset: '2026-12-24T00:00:00.000Z' },
      ],
      error: null,
    });
    expect(fetchUsage).toHaveBeenCalledExactlyOnceWith('https://opencode.ai/inference/go/v1/usage', {
      method: 'GET',
      headers: { Authorization: 'Bearer fixture-selected' },
      redirect: 'error',
      signal: expect.any(AbortSignal),
    });
    expect(getPath).not.toHaveBeenCalled();
  });

  it('does not fall back to the signed-in workspace when its configured key is rejected', async () => {
    const getPath = vi.fn(async () => '/bin');
    const fetchUsage = vi.fn<typeof fetch>(async () => new Response('private-error', { status: 401 }));
    const result = await readOpencodeQuota({
      subscription: { ...subscription, env: { OPENCODE_API_KEY: 'fixture-rejected' } },
      fetchUsage,
      getPath,
    });
    expect(result).toEqual({ rows: [], error: 'OpenCode Go limits unavailable; check OpenCode login and connectivity' });
    expect(getPath).not.toHaveBeenCalled();
  });

  it('handles timeouts and aborted reads', async () => {
    const binary = await fakeOpencode('exec /bin/sleep 10');
    const options = {
      subscription,
      baseEnv: { AI_ORCHESTRATOR_OPENCODE_QUOTA_BIN: binary },
      getPath: async () => '/bin',
    };
    expect(await readOpencodeQuota({ ...options, timeoutMs: 25 })).toMatchObject({ rows: [], error: expect.any(String) });
    const controller = new AbortController();
    const result = readOpencodeQuota({ ...options, signal: controller.signal });
    controller.abort();
    expect(await result).toMatchObject({ rows: [], error: expect.any(String) });
  });
});
