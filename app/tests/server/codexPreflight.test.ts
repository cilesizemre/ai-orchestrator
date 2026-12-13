import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { preflight, type CoordinatorSubscription } from '../../server/acp/preflight.js';

const codex: CoordinatorSubscription = { id: 'codex-work', name: 'Work ChatGPT', backend: 'codex', enabled: true, isDefault: true, configDir: null, preLaunchCommand: 'must-not-run', env: {}, models: null, showQuota: true };

describe('Codex ChatGPT preflight', () => {
  let temp: string;
  beforeEach(async () => { temp = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-preflight-')); });
  afterEach(async () => { await fs.rm(temp, { recursive: true, force: true }); });

  async function check(status: string, code = 0) {
    const binary = path.join(temp, 'codex');
    const adapter = path.join(temp, 'adapter.js');
    await fs.writeFile(adapter, '// fake ACP entry');
    await fs.writeFile(binary, `#!/bin/sh\n[ -z "$OPENAI_API_KEY" ] && [ -z "$CODEX_API_KEY" ] && [ -z "$OPENAI_BASE_URL" ] || exit 9\n[ "$CODEX_HOME" = "${temp}" ] || exit 8\nprintf '%s\\n' '${status}' >&2\nexit ${code}\n`, { mode: 0o755 });
    return preflight({ ...codex, env: { CODEX_HOME: temp, OPENAI_API_KEY: 'subscription-api-key', CODEX_API_KEY: 'subscription-codex-key', OPENAI_BASE_URL: 'https://unused.invalid' } }, {
      baseEnv: { HOME: temp, CODEX_HOME: "/wrong/ambient-account", OPENAI_API_KEY: 'unused', CODEX_API_KEY: 'unused', OPENAI_BASE_URL: 'https://unused.invalid' },
      getPath: async () => '/usr/bin:/bin', codexBinary: binary, codexAcpEntry: adapter,
    });
  }

  it('accepts ChatGPT login without mutating or exposing credentials', async () => {
    expect(await check('Logged in using ChatGPT')).toEqual({ ok: true });
  });

  it('rejects API-key login, missing credentials and failed status probes', async () => {
    for (const [message, code] of [['Logged in using an API key', 0], ['Not logged in', 1], ['Logged in using ChatGPT', 1]] as const) {
      expect(await check(message, code)).toMatchObject({ ok: false, fix: `mkdir -p -m 700 '${temp}' && CODEX_HOME='${temp}' '${path.join(temp, 'codex')}' login` });
    }
  });

  it('probes and reports the native default home over a competing ambient account', async () => {
    const binary = path.join(temp, 'codex');
    const adapter = path.join(temp, 'adapter.js');
    await fs.writeFile(adapter, '// fake ACP entry');
    await fs.writeFile(binary, [
      '#!/bin/sh',
      '[ "$CODEX_HOME" = "$HOME/.codex" ] || exit 8',
      'printf "%s\\n" "$LOGIN_STATUS"',
    ].join('\n') + '\n', { mode: 0o755 });
    const baseEnv = { HOME: temp, CODEX_HOME: path.join(temp, 'ambient-account') };
    const opts = { getPath: async () => '/usr/bin:/bin', codexBinary: binary, codexAcpEntry: adapter };
    expect(await preflight(codex, {
      ...opts, baseEnv: { ...baseEnv, LOGIN_STATUS: 'Logged in using ChatGPT' },
    })).toEqual({ ok: true });
    expect(await preflight(codex, {
      ...opts, baseEnv: { ...baseEnv, LOGIN_STATUS: 'Not logged in' },
    })).toMatchObject({ ok: false, fix: `mkdir -p -m 700 '${path.join(temp, '.codex')}' && CODEX_HOME='${path.join(temp, '.codex')}' '${path.join(temp, 'codex')}' login` });
  });

  it('reports a missing packaged runtime with an installation fix', async () => {
    expect(await preflight({ ...codex, env: { CODEX_HOME: temp, OPENAI_API_KEY: 'subscription-api-key', CODEX_API_KEY: 'subscription-codex-key', OPENAI_BASE_URL: 'https://unused.invalid' } }, { baseEnv: {}, getPath: async () => '/usr/bin', codexBinary: '/missing', codexAcpEntry: '/missing' })).toMatchObject({ ok: false, fix: 'npm --prefix app ci' });
  });
});
