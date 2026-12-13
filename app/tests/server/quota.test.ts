import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { QuotaView, Subscription } from '../../shared/types.js';
import {
  opencodeLimitHitAt,
  opencodeMonthUsd,
  parseAgyUsage,
  QuotaService,
  readQuota,
} from '../../server/quota/quota.js';

const cleanups: Array<() => Promise<void>> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

const SAMPLE_USAGE = [
  'agy: Gemini Models / Five Hour Limit Remaining: 64% left, resets 2026-11-26T17:02:51Z',
  'agy: Gemini Models / Weekly Limit Remaining: 100% left, window not started',
  'agy: Claude/GPT Models / Five Hour Limit Remaining: 12% left, resets 2026-11-26T18:30:00Z',
  'agy: Claude/GPT Models / Weekly Limit Remaining: unknown, resets 2026-12-01T00:00:00Z',
  'agy: missing',
  'agy: cannot read /usage',
  'some unrelated line',
  '',
].join('\n');

interface SummarySession {
  backend: string;
  session: string;
  est_go_usage_usd?: number;
}

async function writeSummary(stateDir: string, stageId: string, updatedAt: string, sessions: SummarySession[]) {
  const dir = path.join(stateDir, stageId);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, 'summary.json'),
    JSON.stringify({ schema: 1, stage_id: stageId, sessions, updated_at: updatedAt }),
    'utf8',
  );
}

interface RoundSummaryInput {
  backend: string;
  status: string;
  notes: string[];
  ended_at: string;
}

async function writeRoundSummary(stateDir: string, stageId: string, round: number, data: RoundSummaryInput) {
  const dir = path.join(stateDir, stageId, `round-${round}`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, 'summary.json'),
    JSON.stringify({ schema: 1, stage_id: stageId, round, ...data }),
    'utf8',
  );
}

async function writeImplStub(aiHome: string, script: string): Promise<void> {
  const binDir = path.join(aiHome, 'bin');
  await fs.mkdir(binDir, { recursive: true });
  const implPath = path.join(binDir, 'impl');
  await fs.writeFile(implPath, script, 'utf8');
  await fs.chmod(implPath, 0o755);
}

const testPath = async (): Promise<string> => process.env.PATH ?? '/usr/bin:/bin';
const emptyClaudeQuota = async () => ({ rows: [], error: 'Plan rate limits unavailable' });
const emptyOpencodeQuota = async () => ({ rows: [], error: 'OpenCode Go limits unavailable' });

function subscription(overrides: Partial<Subscription> & Pick<Subscription, 'id' | 'name' | 'backend'>): Subscription {
  return {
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

const PERSONAL = subscription({ id: 'claude', name: 'Claude · Personal', backend: 'claude', configDir: '~/.claude-personal' });
const WORK = subscription({ id: 'work', name: 'Claude · Work', backend: 'claude', configDir: '/Users/tester/.claude-work' });
const AGY = subscription({ id: 'agy', name: 'Antigravity', backend: 'agy' });
const OPENCODE = subscription({ id: 'opencode', name: 'OpenCode Go', backend: 'opencode' });
const DEEPSEEK = subscription({ id: 'deepseek', name: 'DeepSeek', backend: 'deepseek' });
const ALL_SUBSCRIPTIONS = [PERSONAL, AGY, OPENCODE, DEEPSEEK];

describe('parseAgyUsage', () => {
  it('parses impl usage agy lines and skips the rest', () => {
    expect(parseAgyUsage(SAMPLE_USAGE)).toEqual([
      {
        group: 'Gemini Models',
        bucket: 'Five Hour Limit Remaining',
        leftPct: 64,
        reset: '2026-11-26T17:02:51Z',
        disabled: false,
      },
      { group: 'Gemini Models', bucket: 'Weekly Limit Remaining', leftPct: 100, reset: null, disabled: false },
      {
        group: 'Claude/GPT Models',
        bucket: 'Five Hour Limit Remaining',
        leftPct: 12,
        reset: '2026-11-26T18:30:00Z',
        disabled: false,
      },
      {
        group: 'Claude/GPT Models',
        bucket: 'Weekly Limit Remaining',
        leftPct: null,
        reset: '2026-12-01T00:00:00Z',
        disabled: false,
      },
    ]);
  });

  it('handles CRLF output and empty text', () => {
    expect(parseAgyUsage('')).toEqual([]);
    expect(parseAgyUsage('agy: G / B: 5% left, resets soon\r\n')).toEqual([
      { group: 'G', bucket: 'B', leftPct: 5, reset: 'soon', disabled: false },
    ]);
  });

  it('parses disabled buckets', () => {
    expect(parseAgyUsage('agy: Claude and GPT models / Five Hour Limit Remaining: disabled\n')).toEqual([
      {
        group: 'Claude and GPT models',
        bucket: 'Five Hour Limit Remaining',
        leftPct: 0,
        reset: null,
        disabled: true,
      },
    ]);
  });
});

describe('opencodeMonthUsd', () => {
  const now = new Date(2026, 10, 15, 12, 0, 0);

  it('takes the highest value per opencode session and sums them', async () => {
    const stateDir = await makeTempDir('ai-orch-quota-');
    await writeSummary(stateDir, 'st-a', new Date(2026, 10, 10, 9).toISOString(), [
      { backend: 'opencode', session: 'ses-1', est_go_usage_usd: 0.5 },
      { backend: 'opencode', session: 'ses-2', est_go_usage_usd: 0.25 },
      { backend: 'agy', session: 'agy-1', est_go_usage_usd: 9 },
    ]);
    await writeSummary(stateDir, 'st-b', new Date(2026, 10, 12, 9).toISOString(), [
      { backend: 'opencode', session: 'ses-1', est_go_usage_usd: 1.5 },
      { backend: 'opencode', session: 'ses-3' },
    ]);
    await writeSummary(stateDir, 'st-c', new Date(2026, 10, 13, 9).toISOString(), [
      { backend: 'opencode', session: 'ses-1', est_go_usage_usd: 1 },
    ]);

    expect(await opencodeMonthUsd(stateDir, now)).toBeCloseTo(1.75, 10);
  });

  it('skips other months, broken files and dirs without summary.json', async () => {
    const stateDir = await makeTempDir('ai-orch-quota-');
    await writeSummary(stateDir, 'st-now', new Date(2026, 10, 20, 9).toISOString(), [
      { backend: 'opencode', session: 'ses-1', est_go_usage_usd: 2 },
    ]);
    await writeSummary(stateDir, 'st-last-month', new Date(2026, 9, 15, 9).toISOString(), [
      { backend: 'opencode', session: 'ses-1', est_go_usage_usd: 7 },
      { backend: 'opencode', session: 'ses-old', est_go_usage_usd: 3 },
    ]);
    await writeSummary(stateDir, 'st-last-year', new Date(2025, 10, 15, 9).toISOString(), [
      { backend: 'opencode', session: 'ses-year', est_go_usage_usd: 4 },
    ]);
    await fs.mkdir(path.join(stateDir, 'st-truncated'));
    await fs.writeFile(path.join(stateDir, 'st-truncated', 'summary.json'), '{"sessions": [', 'utf8');
    await fs.mkdir(path.join(stateDir, 'st-running', 'round-1'), { recursive: true });
    await fs.writeFile(path.join(stateDir, 'agent-limits.log'), 'noise\n', 'utf8');

    expect(await opencodeMonthUsd(stateDir, now)).toBe(2);
  });

  it('returns 0 when the state dir does not exist', async () => {
    const stateDir = await makeTempDir('ai-orch-quota-');
    expect(await opencodeMonthUsd(path.join(stateDir, 'missing'), now)).toBe(0);
  });
});

describe('opencodeLimitHitAt', () => {
  const now = new Date('2026-11-26T18:00:00.000Z');
  const limitNote =
    'child_error: provider.go-limit: OpenCode Go weekly usage limit reached. Switch to a free model, or turn on Extra Usage on the Go page in OpenCode Console to keep going.';

  it('finds the newest opencode quota round with a usage limit note within 7 days', async () => {
    const stateDir = await makeTempDir('ai-orch-quota-');
    await writeRoundSummary(stateDir, 'st-1', 1, {
      backend: 'opencode',
      status: 'quota',
      notes: [limitNote],
      ended_at: '2026-11-24T10:00:00Z',
    });
    await writeRoundSummary(stateDir, 'st-2', 2, {
      backend: 'opencode',
      status: 'quota',
      notes: [limitNote],
      ended_at: '2026-11-26T15:30:00Z',
    });

    expect(await opencodeLimitHitAt(stateDir, now)).toBe('2026-11-26T15:30:00Z');
  });

  it('ignores limit hits 7 days old or older', async () => {
    const stateDir = await makeTempDir('ai-orch-quota-');
    await writeRoundSummary(stateDir, 'st-old', 1, {
      backend: 'opencode',
      status: 'quota',
      notes: [limitNote],
      ended_at: '2026-11-19T18:00:00Z',
    });
    await writeRoundSummary(stateDir, 'st-older', 1, {
      backend: 'opencode',
      status: 'quota',
      notes: [limitNote],
      ended_at: '2026-11-18T12:00:00Z',
    });

    expect(await opencodeLimitHitAt(stateDir, now)).toBeNull();
  });

  it('ignores other backends, non-quota rounds, and notes without usage limit', async () => {
    const stateDir = await makeTempDir('ai-orch-quota-');
    await writeRoundSummary(stateDir, 'st-agy', 1, {
      backend: 'agy',
      status: 'quota',
      notes: [limitNote],
      ended_at: '2026-11-26T17:00:00Z',
    });
    await writeRoundSummary(stateDir, 'st-claude', 1, {
      backend: 'claude',
      status: 'quota',
      notes: [limitNote],
      ended_at: '2026-11-26T17:00:00Z',
    });
    await writeRoundSummary(stateDir, 'st-failed', 1, {
      backend: 'opencode',
      status: 'failed',
      notes: [limitNote],
      ended_at: '2026-11-26T17:00:00Z',
    });
    await writeRoundSummary(stateDir, 'st-other-note', 1, {
      backend: 'opencode',
      status: 'quota',
      notes: ['rate limit exceeded'],
      ended_at: '2026-11-26T17:00:00Z',
    });

    expect(await opencodeLimitHitAt(stateDir, now)).toBeNull();
  });

  it('falls back to plain round files when summary.json is absent', async () => {
    const stateDir = await makeTempDir('ai-orch-quota-');
    const r1 = path.join(stateDir, 'st-legacy', 'round-1');
    const r2 = path.join(stateDir, 'st-legacy', 'round-2');
    await fs.mkdir(r1, { recursive: true });
    await fs.mkdir(r2, { recursive: true });

    await fs.writeFile(path.join(r1, 'backend'), 'opencode\n', 'utf8');
    await fs.writeFile(path.join(r1, 'outcome'), 'quota\n', 'utf8');
    await fs.writeFile(path.join(r1, 'stderr.log'), `${limitNote}\n`, 'utf8');
    const hit1 = new Date('2026-11-26T14:00:00.000Z');
    await fs.utimes(path.join(r1, 'outcome'), hit1, hit1);

    await fs.writeFile(path.join(r2, 'backend'), 'opencode\n', 'utf8');
    await fs.writeFile(path.join(r2, 'outcome'), 'quota\n', 'utf8');
    await fs.writeFile(path.join(r2, 'child.out'), `${limitNote}\n`, 'utf8');
    const hit2 = new Date('2026-11-26T16:30:00.000Z');
    await fs.utimes(path.join(r2, 'outcome'), hit2, hit2);

    expect(await opencodeLimitHitAt(stateDir, now)).toBe(hit2.toISOString());
  });
});

describe('readQuota', () => {
  const now = new Date(2026, 10, 15, 12, 0, 0);

  it('reads enabled Codex accounts with selected environments, suppresses API billing and skips hidden accounts', async () => {
    const aiHome = await makeTempDir('ai-orch-codex-home-');
    const stateDir = await makeTempDir('ai-orch-codex-state-');
    const capture = path.join(aiHome, 'calls');
    const prelaunchMarker = path.join(aiHome, 'prelaunch');
    await writeImplStub(aiHome, `#!/bin/sh
[ "$1" = usage ] && [ "$2" = codex ] || exit 2
[ -z "$OPENAI_API_KEY" ] && [ -z "$CODEX_API_KEY" ] && [ -z "$OPENAI_BASE_URL" ] || exit 3
[ "$PATH" = /selected/path ] && [ "$MODEL_PROVIDER" = openai ] || exit 4
printf '%s\\n' "$CODEX_HOME" >> "$CAPTURE"
case "$CODEX_HOME" in
  /accounts/personal) echo 'codex: five_hour: 72% left, resets 2026-11-27T19:00:00Z' ;;
  /accounts/work) echo 'codex: five_hour: 35% left, resets unknown' ;;
  *) exit 5 ;;
esac
`);
    const personal = subscription({
      id: 'codex-personal', name: 'Codex · Personal', backend: 'codex',
      env: { CODEX_HOME: '/accounts/personal', PATH: '/selected/path', OPENAI_API_KEY: 'sub-key' },
      preLaunchCommand: `touch ${prelaunchMarker}`,
    });
    const work = { ...personal, id: 'codex-work', name: 'Codex · Work', env: { ...personal.env, CODEX_HOME: '/accounts/work' } };
    const quota = await readQuota(aiHome, stateDir, now, {
      subscriptions: [personal, { ...personal, id: 'disabled', enabled: false }, work, { ...personal, id: 'hidden', showQuota: false }],
      getPath: async () => '/base/path',
      baseEnv: { HOME: '/base/home', CODEX_HOME: '/wrong/account', CODEX_API_KEY: 'base-key', OPENAI_BASE_URL: 'https://unused.invalid', CAPTURE: capture },
    });
    expect(quota.codex?.map(account => [account.subscriptionId, account.name, account.rows[0]?.leftPct, account.error])).toEqual([
      ['codex-personal', 'Codex · Personal', 72, null],
      ['codex-work', 'Codex · Work', 35, null],
    ]);
    expect((await fs.readFile(capture, 'utf8')).trim().split('\n').sort()).toEqual(['/accounts/personal', '/accounts/work']);
    await expect(fs.stat(prelaunchMarker)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not start a Codex usage process when no account shows quota', async () => {
    const aiHome = await makeTempDir('ai-orch-codex-hidden-');
    const stateDir = await makeTempDir('ai-orch-state-');
    const capture = path.join(aiHome, 'unexpected-call');
    await writeImplStub(aiHome, `#!/bin/sh\necho called > '${capture}'\nexit 9\n`);
    const codex = subscription({ id: 'codex', name: 'Codex', backend: 'codex' });
    const quota = await readQuota(aiHome, stateDir, now, {
      subscriptions: [{ ...codex, enabled: false }, { ...codex, id: 'hidden', showQuota: false }],
    });
    expect(quota.codex).toEqual([]);
    await expect(fs.stat(capture)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reads only visible OpenCode accounts and preserves their independent windows', async () => {
    const stateDir = await makeTempDir('ai-orch-state-');
    const reads: Subscription[] = [];
    const work = { ...OPENCODE, id: 'opencode-work', name: 'OpenCode Go · Work', env: { XDG_DATA_HOME: '/work' } };
    const quota = await readQuota(null, stateDir, now, {
      subscriptions: [OPENCODE, { ...OPENCODE, id: 'disabled', enabled: false }, work,
        { ...OPENCODE, id: 'hidden', showQuota: false }],
      readOpencodeQuota: async ({ subscription }) => {
        reads.push(subscription);
        if (subscription.id === work.id) return emptyOpencodeQuota();
        return { rows: [{ key: 'monthly', label: 'monthly', leftPct: 50, reset: null }], error: null };
      },
    });

    expect(reads).toEqual([OPENCODE, work]);
    expect(quota.opencode).toEqual([
      { subscriptionId: OPENCODE.id, name: OPENCODE.name,
        rows: [{ key: 'monthly', label: 'monthly', leftPct: 50, reset: null }], error: null },
      { subscriptionId: work.id, name: work.name, rows: [], error: 'OpenCode Go limits unavailable' },
    ]);
  });

  it('runs <aiHome>/bin/impl usage agy and reads the month spend', async () => {
    const aiHome = await makeTempDir('ai-orch-home-');
    const stateDir = await makeTempDir('ai-orch-state-');
    await writeImplStub(
      aiHome,
      [
        '#!/bin/sh',
        'if [ "$1" = usage ] && [ "$2" = agy ]; then',
        "  echo 'agy: Gemini Models / Five Hour Limit Remaining: 64% left, resets 2026-11-26T17:02:51Z'",
        "  echo 'agy: Gemini Models / Weekly Limit Remaining: 100% left, window not started'",
        '  exit 0',
        'fi',
        'exit 2',
        '',
      ].join('\n'),
    );
    await writeSummary(stateDir, 'st-a', new Date(2026, 10, 10, 9).toISOString(), [
      { backend: 'opencode', session: 'ses-1', est_go_usage_usd: 4.1 },
    ]);

    const quota = await readQuota(aiHome, stateDir, now, {
      subscriptions: ALL_SUBSCRIPTIONS,
      getPath: testPath,
      readOpencodeQuota: emptyOpencodeQuota,
    });

    expect(quota).toEqual({
      agy: [
        {
          group: 'Gemini Models',
          bucket: 'Five Hour Limit Remaining',
          leftPct: 64,
          reset: '2026-11-26T17:02:51Z',
          disabled: false,
        },
        { group: 'Gemini Models', bucket: 'Weekly Limit Remaining', leftPct: 100, reset: null, disabled: false },
      ],
      agyError: null,
      codex: [],
      opencode: [{ subscriptionId: OPENCODE.id, name: OPENCODE.name, rows: [], error: 'OpenCode Go limits unavailable' }],
      claude: [],
      show: { agy: true, opencode: true, deepseek: true },
      opencodeMonthUsd: 4.1,
      opencodeLimitHitAt: null,
      checkedAt: now.toISOString(),
    });
  });

  it('gives no agy rows and a note when impl usage agy fails', async () => {
    const aiHome = await makeTempDir('ai-orch-home-');
    const stateDir = await makeTempDir('ai-orch-state-');
    await writeImplStub(aiHome, '#!/bin/sh\necho "agy: cannot read /usage"\nexit 2\n');

    const quota = await readQuota(aiHome, stateDir, now, {
      subscriptions: ALL_SUBSCRIPTIONS,
      getPath: testPath,
      readOpencodeQuota: emptyOpencodeQuota,
    });

    expect(quota.agy).toEqual([]);
    expect(quota.agyError).toBe('impl usage agy failed: agy: cannot read /usage');
    expect(quota.claude).toEqual([]);
    expect(quota.opencodeMonthUsd).toBe(0);
  });

  it('gives a note when the impl binary is missing', async () => {
    const aiHome = await makeTempDir('ai-orch-home-');
    const stateDir = await makeTempDir('ai-orch-state-');

    const quota = await readQuota(aiHome, stateDir, now, {
      subscriptions: ALL_SUBSCRIPTIONS,
      getPath: testPath,
      readOpencodeQuota: emptyOpencodeQuota,
    });

    expect(quota.agy).toEqual([]);
    expect(quota.agyError).toMatch(/^impl usage agy failed: /);
  });

  it('names install.sh when impl is not found', async () => {
    const stateDir = await makeTempDir('ai-orch-state-');
    const quota = await readQuota(null, stateDir, now, {
      subscriptions: ALL_SUBSCRIPTIONS,
      getPath: testPath,
      readOpencodeQuota: emptyOpencodeQuota,
    });
    expect(quota.agy).toEqual([]);
    expect(quota.agyError).toBe('impl not found; run install.sh');
  });

  it('never runs impl usage agy when no agy subscription shows quota', async () => {
    const aiHome = await makeTempDir('ai-orch-home-');
    const stateDir = await makeTempDir('ai-orch-state-');
    const marker = path.join(aiHome, 'impl-was-called');
    await writeImplStub(aiHome, `#!/bin/sh\ntouch '${marker}'\necho 'agy: G / B: 50% left, window not started'\n`);

    const quota = await readQuota(aiHome, stateDir, now, {
      subscriptions: [PERSONAL, { ...AGY, showQuota: false }, { ...OPENCODE, enabled: false }],
      getPath: testPath,
    });

    await expect(fs.access(marker)).rejects.toThrow();
    expect(quota.agy).toEqual([]);
    expect(quota.agyError).toBeNull();
    expect(quota.show).toEqual({ agy: false, opencode: false, deepseek: false });
  });
});

describe('QuotaService', () => {
  it('publishes on start and on refresh, and stops after close', async () => {
    const aiHome = await makeTempDir('ai-orch-home-');
    const stateDir = await makeTempDir('ai-orch-state-');
    await writeImplStub(aiHome, "#!/bin/sh\necho 'agy: G / B: 50% left, window not started'\n");
    const updates: QuotaView[] = [];
    const service = new QuotaService({
      aiHome,
      stateDir,
      getPath: testPath,
      getSubscriptions: async () => ALL_SUBSCRIPTIONS,
      readOpencodeQuota: emptyOpencodeQuota,
      onUpdate: (q) => updates.push(q),
    });

    expect(service.current()).toBeNull();
    await service.refresh();
    expect(updates).toHaveLength(0);

    await service.start();
    expect(updates).toHaveLength(1);
    expect(service.current()?.agy).toEqual([{ group: 'G', bucket: 'B', leftPct: 50, reset: null, disabled: false }]);

    await service.refresh();
    expect(updates).toHaveLength(2);
    expect(service.current()?.claude).toEqual([]);

    service.close();
    await service.refresh();
    expect(updates).toHaveLength(2);
  });

  it('reads the current subscriptions on every refresh', async () => {
    const stateDir = await makeTempDir('ai-orch-state-');
    let subscriptions = [OPENCODE];
    const service = new QuotaService({
      aiHome: null,
      stateDir,
      getPath: testPath,
      getSubscriptions: async () => subscriptions,
      readOpencodeQuota: emptyOpencodeQuota,
      onUpdate: () => undefined,
    });
    await service.start();
    expect(service.current()?.opencode?.map((account) => account.subscriptionId)).toEqual(['opencode']);
    expect(service.current()?.claude).toEqual([]);

    subscriptions = [OPENCODE, { ...OPENCODE, id: 'other-opencode' }];
    await service.refresh();
    expect(service.current()?.opencode?.map((account) => account.subscriptionId)).toEqual(['opencode', 'other-opencode']);
    service.close();
  });
});
