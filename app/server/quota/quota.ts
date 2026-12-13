import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  AgyQuotaRow,
  Backend,
  ClaudeQuotaAccount,
  ProviderQuotaAccount,
  QuotaShow,
  QuotaView,
  Subscription,
} from '../../shared/types.js';
import { loginPath } from '../env/loginPath.js';
import { readCodexQuota } from './codexQuota.js';
import { readOpencodeQuota, type OpencodeQuotaResult, type ReadOpencodeQuotaOptions } from './opencodeQuota.js';
export interface ReadQuotaOptions {
  subscriptions: Subscription[];
  implBin?: string;
  getPath?: () => Promise<string>;
  baseEnv?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  readOpencodeQuota?: (opts: ReadOpencodeQuotaOptions) => Promise<OpencodeQuotaResult>;
}

export interface QuotaServiceOptions {
  aiHome: string | null;
  stateDir: string;
  implBin?: string;
  getPath?: () => Promise<string>;
  baseEnv?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv);
  intervalMs?: number;
  getSubscriptions: () => Promise<Subscription[]>;
  readOpencodeQuota?: (opts: ReadOpencodeQuotaOptions) => Promise<OpencodeQuotaResult>;
  onUpdate: (quota: QuotaView) => void;
}

export const QUOTA_REFRESH_MS = 5 * 60_000;
const USAGE_TIMEOUT_MS = 90_000;
const USAGE_MAX_BUFFER = 1024 * 1024;
const ERROR_MAX_LENGTH = 300;
const NO_IMPL_NOTE = 'impl not found; run install.sh';
const OPENCODE_LIMIT_WINDOW_MS = 7 * 24 * 60 * 60_000;

// "agy: <group> / <bucket>: <rest>"
const AGY_LINE_RE = /^agy:\s+(.+?)\s+\/\s+(.+):\s+(\S.*)$/;
// "<N>% left" at the start of the rest
const LEFT_RE = /^(\d+(?:\.\d+)?)%\s+left\b/;
// "resets <time>" after a comma
const RESET_RE = /,\s*resets\s+(\S.*)$/;
const ROUND_DIR_RE = /^round-\d+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseLeftPct(rest: string): number | null {
  const pct = Number(LEFT_RE.exec(rest)?.[1]);
  return Number.isFinite(pct) ? pct : null;
}

function parseReset(rest: string): string | null {
  const reset = RESET_RE.exec(rest)?.[1]?.trim();
  return reset && reset !== 'unknown' ? reset : null;
}

export function parseAgyUsage(text: string): AgyQuotaRow[] {
  const rows: AgyQuotaRow[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = AGY_LINE_RE.exec(line.trim());
    const group = match?.[1];
    const bucket = match?.[2];
    const rest = match?.[3]?.trim();
    if (!group || !bucket || !rest) {
      continue;
    }
    if (rest === 'disabled') {
      rows.push({ group, bucket, leftPct: 0, reset: null, disabled: true });
      continue;
    }
    rows.push({ group, bucket, leftPct: parseLeftPct(rest), reset: parseReset(rest), disabled: false });
  }
  return rows;
}

function isInMonthOf(value: unknown, now: Date): boolean {
  if (typeof value !== 'string' || !value) {
    return false;
  }
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) {
    return false;
  }
  return at.getFullYear() === now.getFullYear() && at.getMonth() === now.getMonth();
}

async function readSummary(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(filePath, 'utf8'));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function collectOpencodeSpend(summary: Record<string, unknown>, highestBySession: Map<string, number>): void {
  if (!Array.isArray(summary.sessions)) {
    return;
  }
  for (const item of summary.sessions) {
    if (!isRecord(item) || item.backend !== 'opencode') {
      continue;
    }
    const session = item.session;
    const usd = item.est_go_usage_usd;
    if (typeof session !== 'string' || !session || typeof usd !== 'number' || !Number.isFinite(usd)) {
      continue;
    }
    highestBySession.set(session, Math.max(usd, highestBySession.get(session) ?? usd));
  }
}

export async function opencodeMonthUsd(stateDir: string, now: Date): Promise<number | null> {
  let entries;
  try {
    entries = await fs.readdir(stateDir, { withFileTypes: true });
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : null;
  }

  const summaries = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => readSummary(path.join(stateDir, entry.name, 'summary.json'))),
  );

  const highestBySession = new Map<string, number>();
  for (const summary of summaries) {
    if (summary && isInMonthOf(summary.updated_at, now)) {
      collectOpencodeSpend(summary, highestBySession);
    }
  }

  let total = 0;
  for (const usd of highestBySession.values()) {
    total += usd;
  }
  return total;
}

function hasUsageLimit(text: string): boolean {
  return text.toLowerCase().includes('usage limit');
}

function isOpencodeLimitHit(
  summary: Record<string, unknown>,
): summary is Record<string, unknown> & { ended_at: string } {
  if (summary.backend !== 'opencode' || summary.status !== 'quota') {
    return false;
  }
  if (typeof summary.ended_at !== 'string' || !summary.ended_at) {
    return false;
  }
  if (!Array.isArray(summary.notes)) {
    return false;
  }
  return summary.notes.some((note) => typeof note === 'string' && hasUsageLimit(note));
}

async function readOptionalText(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

async function readLegacyOpencodeLimitHit(roundDir: string): Promise<string | null> {
  const [backend, outcome] = await Promise.all([
    readOptionalText(path.join(roundDir, 'backend')),
    readOptionalText(path.join(roundDir, 'outcome')),
  ]);
  if (backend?.trim() !== 'opencode' || outcome?.trim() !== 'quota') {
    return null;
  }
  const [stderr, childOut] = await Promise.all([
    readOptionalText(path.join(roundDir, 'stderr.log')),
    readOptionalText(path.join(roundDir, 'child.out')),
  ]);
  if (!hasUsageLimit(stderr ?? '') && !hasUsageLimit(childOut ?? '')) {
    return null;
  }
  try {
    const stat = await fs.stat(path.join(roundDir, 'outcome'));
    return stat.mtime.toISOString();
  } catch {
    return null;
  }
}

async function readRoundLimitHit(roundDir: string): Promise<string | null> {
  const summary = await readSummary(path.join(roundDir, 'summary.json'));
  if (summary !== null) {
    return isOpencodeLimitHit(summary) ? summary.ended_at : null;
  }
  return readLegacyOpencodeLimitHit(roundDir);
}

async function readStageLimitHits(stageDir: string): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(stageDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const hits = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && ROUND_DIR_RE.test(entry.name))
      .map((entry) => readRoundLimitHit(path.join(stageDir, entry.name))),
  );
  return hits.filter((item): item is string => item !== null);
}

export async function opencodeLimitHitAt(stateDir: string, now: Date): Promise<string | null> {
  let entries;
  try {
    entries = await fs.readdir(stateDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const perStage = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => readStageLimitHits(path.join(stateDir, entry.name))),
  );

  const nowMs = now.getTime();
  let newestAt = -Infinity;
  let newestIso: string | null = null;

  for (const hits of perStage) {
    for (const hitAt of hits) {
      const at = Date.parse(hitAt);
      if (!Number.isFinite(at) || nowMs - at >= OPENCODE_LIMIT_WINDOW_MS) {
        continue;
      }
      if (at > newestAt) {
        newestAt = at;
        newestIso = hitAt;
      }
    }
  }

  return newestIso;
}

function lastNonEmptyLine(text: string): string | null {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]?.trim();
    if (trimmed) {
      return trimmed;
    }
  }
  return null;
}

function failureNote(detail: string): string {
  return `impl usage agy failed: ${detail}`.slice(0, ERROR_MAX_LENGTH);
}

async function resolvePath(getPath: (() => Promise<string>) | undefined): Promise<string> {
  try {
    return await (getPath ?? loginPath)();
  } catch {
    return process.env.PATH ?? '';
  }
}

async function runAgyUsage(
  implBin: string,
  opts: ReadQuotaOptions,
): Promise<{ rows: AgyQuotaRow[]; error: string | null }> {
  const env: NodeJS.ProcessEnv = { ...(opts.baseEnv ?? process.env), PATH: await resolvePath(opts.getPath) };

  return new Promise((resolve) => {
    try {
      const child = execFile(
        implBin,
        ['usage', 'agy'],
        {
          env,
          shell: false,
          timeout: opts.timeoutMs ?? USAGE_TIMEOUT_MS,
          maxBuffer: USAGE_MAX_BUFFER,
          ...(opts.signal ? { signal: opts.signal } : {}),
        },
        (err, stdout, stderr) => {
          const rows = parseAgyUsage(stdout);
          if (err && rows.length === 0) {
            const detail = lastNonEmptyLine(stdout) ?? lastNonEmptyLine(stderr) ?? err.message;
            resolve({ rows: [], error: failureNote(detail) });
            return;
          }
          resolve({ rows, error: rows.length === 0 ? 'impl usage agy printed no quota rows' : null });
        },
      );
      child.stdin?.end();
    } catch (err) {
      resolve({ rows: [], error: failureNote(err instanceof Error ? err.message : String(err)) });
    }
  });
}

function showsQuota(sub: Subscription, backend: Backend): boolean {
  return sub.backend === backend && sub.enabled && sub.showQuota;
}

function quotaShow(subs: Subscription[]): QuotaShow {
  const anyShows = (backend: Backend): boolean => subs.some((sub) => showsQuota(sub, backend));
  return { agy: anyShows('agy'), opencode: anyShows('opencode'), deepseek: anyShows('deepseek') };
}

async function readAgyQuota(
  implBin: string | null,
  show: boolean,
  opts: ReadQuotaOptions,
): Promise<{ rows: AgyQuotaRow[]; error: string | null }> {
  if (!show) {
    return { rows: [], error: null };
  }
  return implBin ? runAgyUsage(implBin, opts) : { rows: [], error: NO_IMPL_NOTE };
}

function readCodexAccounts(implBin: string | null, opts: ReadQuotaOptions): Promise<ClaudeQuotaAccount[]> {
  return Promise.all(opts.subscriptions.filter((sub) => showsQuota(sub, 'codex')).map(async (subscription) => {
    const result = await readCodexQuota(implBin, { ...opts, subscription });
    return { subscriptionId: subscription.id, name: subscription.name, ...result };
  }));
}

function readOpencodeAccounts(opts: ReadQuotaOptions): Promise<ProviderQuotaAccount[]> {
  const reader = opts.readOpencodeQuota ?? readOpencodeQuota;
  return Promise.all(opts.subscriptions.filter((sub) => showsQuota(sub, 'opencode')).map(async (subscription) => {
    const result = await reader({ ...opts, subscription });
    return { subscriptionId: subscription.id, name: subscription.name, ...result };
  }));
}

export async function readQuota(
  aiHome: string | null,
  stateDir: string,
  now: Date,
  opts: ReadQuotaOptions,
): Promise<QuotaView> {
  const implBin = opts.implBin ?? (aiHome ? path.join(aiHome, 'bin', 'impl') : null);
  const show = quotaShow(opts.subscriptions);
  const [agy, monthUsd, limitHitAt, codex, opencode] = await Promise.all([
    readAgyQuota(implBin, show.agy, opts),
    opencodeMonthUsd(stateDir, now),
    opencodeLimitHitAt(stateDir, now),
    readCodexAccounts(implBin, opts),
    readOpencodeAccounts(opts),
  ]);
  return {
    agy: agy.rows,
    agyError: agy.error,
    claude: [],
    codex,
    opencode,
    show,
    opencodeMonthUsd: monthUsd,
    opencodeLimitHitAt: limitHitAt,
    checkedAt: now.toISOString(),
  };
}

export class QuotaService {
  private readonly opts: QuotaServiceOptions;
  private readonly abort = new AbortController();
  private latest: QuotaView | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<void> | null = null;
  private pending = false;
  private started = false;
  private closed = false;

  constructor(opts: QuotaServiceOptions) {
    this.opts = opts;
  }

  current(): QuotaView | null {
    return this.latest;
  }

  start(): Promise<void> {
    if (this.closed) {
      return Promise.resolve();
    }
    if (this.started) {
      return this.inFlight ?? Promise.resolve();
    }
    this.started = true;
    this.timer = setInterval(() => {
      void this.refresh();
    }, this.opts.intervalMs ?? QUOTA_REFRESH_MS);
    this.timer.unref();
    return this.refresh();
  }

  refresh(): Promise<void> {
    if (!this.started || this.closed) {
      return Promise.resolve();
    }
    if (this.inFlight) {
      this.pending = true;
      return this.inFlight;
    }
    const run = this.runOnce().finally(() => {
      if (this.inFlight === run) {
        this.inFlight = null;
      }
      if (this.pending && !this.closed) {
        this.pending = false;
        void this.refresh();
      }
    });
    this.inFlight = run;
    return run;
  }

  close(): void {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.abort.abort();
  }

  private async runOnce(): Promise<void> {
    const baseEnv = typeof this.opts.baseEnv === 'function' ? this.opts.baseEnv() : this.opts.baseEnv;
    let quota: QuotaView;
    try {
      const subscriptions = await this.opts.getSubscriptions();
      quota = await readQuota(this.opts.aiHome, this.opts.stateDir, new Date(), {
        subscriptions,
        ...(this.opts.implBin ? { implBin: this.opts.implBin } : {}),
        ...(this.opts.getPath ? { getPath: this.opts.getPath } : {}),
        ...(this.opts.readOpencodeQuota ? { readOpencodeQuota: this.opts.readOpencodeQuota } : {}),
        ...(baseEnv ? { baseEnv } : {}),
        signal: this.abort.signal,
      });
    } catch {
      return;
    }
    if (this.closed) {
      return;
    }
    this.latest = quota;
    this.opts.onUpdate(quota);
  }
}
