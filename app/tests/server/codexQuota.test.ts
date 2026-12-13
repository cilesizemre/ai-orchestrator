import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Subscription } from '../../shared/types.js';
import { parseCodexUsage, readCodexQuota } from '../../server/quota/codexQuota.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('Codex quota', () => {
  it('parses CLI windows, exhausted quotas, unknown values and reset timestamps', () => {
    expect(parseCodexUsage([
      'codex: five_hour: 0% left, resets 2026-11-27T17:26:14Z',
      'codex: seven_day: 56% left, resets 2026-12-03T06:29:07Z',
      'codex: model/primary: unknown, resets unknown',
      'codex: credits available',
      'agy: Gemini / Weekly: 99% left',
    ].join('\n'))).toEqual([
      { key: 'five_hour', label: 'codex · 5h', leftPct: 0, reset: '2026-11-27T17:26:14.000Z' },
      { key: 'seven_day', label: 'codex · weekly', leftPct: 56, reset: '2026-12-03T06:29:07.000Z' },
      { key: 'model/primary', label: 'codex · model/primary', leftPct: null, reset: null },
    ]);
  });

  it('ignores malformed windows and percentages outside the real range', () => {
    expect(parseCodexUsage('codex: five_hour: 101% left\ncodex: seven_day: -1% left\ncodex: five_hour: NaN% left')).toEqual([]);
  });

  it('uses the shared usage command with the managed account and no inherited API billing', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-quota-test-'));
    dirs.push(dir);
    const binary = path.join(dir, 'impl');
    const capture = path.join(dir, 'env');
    await fs.writeFile(binary, `#!/bin/sh
test "$1" = usage && test "$2" = codex || exit 2
printf '%s\\n' "$CODEX_HOME" "$OPENAI_API_KEY" "$CODEX_API_KEY" "$OPENAI_BASE_URL" "$CODEX_BIN" > "$CAPTURE"
echo 'codex: five_hour: 72% left, resets unknown'
`, { mode: 0o755 });
    const result = await readCodexQuota(binary, {
      baseEnv: {
        PATH: process.env.PATH,
        CODEX_HOME: '/existing/managed-account',
        OPENAI_API_KEY: 'dummy-api-key',
        CODEX_API_KEY: 'dummy-codex-key',
        OPENAI_BASE_URL: 'https://example.invalid',
        CAPTURE: capture,
      },
    });
    expect(result).toEqual({ rows: [{ key: 'five_hour', label: 'codex · 5h', leftPct: 72, reset: null }], error: null });
    const values = (await fs.readFile(capture, 'utf8')).split('\n');
    expect(values.slice(0, 4)).toEqual(['/existing/managed-account', '', '', '']);
    expect(values[4]).toContain('@openai/codex-');
  });

  it.each([
    { selector: undefined, selectedPath: '.codex' },
    { selector: '~/saved/account', selectedPath: 'saved/account' },
  ])('reads the saved account with selector $selector instead of the ambient account', async ({ selector, selectedPath }) => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-quota-home-'));
    dirs.push(home);
    const selected = path.join(home, selectedPath);
    const ambient = path.join(home, 'ambient-account');
    for (const [dir, percent] of [[selected, 72], [ambient, 19]] as const) {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'fixture-usage'), `codex: seven_day: ${percent}% left, resets unknown\n`);
    }
    const binary = path.join(home, 'impl');
    await fs.writeFile(binary, '#!/bin/sh\nexec /bin/cat "$CODEX_HOME/fixture-usage"\n', { mode: 0o755 });
    const subscription: Subscription = {
      id: 'codex', name: 'ChatGPT', backend: 'codex', enabled: true, isDefault: true,
      configDir: null, preLaunchCommand: null, env: selector ? { CODEX_HOME: selector } : {},
      models: null, showQuota: true,
    };
    expect(await readCodexQuota(binary, {
      subscription,
      baseEnv: { HOME: home, CODEX_HOME: ambient },
      getPath: async () => '/usr/bin:/bin',
    })).toEqual({ rows: [{ key: 'seven_day', label: 'codex · weekly', leftPct: 72, reset: null }], error: null });
  });

  it('reports missing tooling without a process or network call', async () => {
    expect(await readCodexQuota(null)).toEqual({ rows: [], error: 'impl not found; run install.sh' });
    expect((await readCodexQuota('/missing/impl')).error).toContain('unavailable');
  });
});
