import { execFile } from 'node:child_process';
import os from 'node:os';
import type { ClaudeQuotaRow, Subscription } from '../../shared/types.js';
import { loginPath } from '../env/loginPath.js';
import { buildChildEnv, expandHome } from '../subscriptions/childEnv.js';

const LIMITS_PATH = '/api/experimental/usage/limits';
const GO_USAGE_URL = 'https://opencode.ai/inference/go/v1/usage';
const TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const WINDOWS = [
  ['rolling', '5h'],
  ['weekly', 'weekly'],
  ['monthly', 'monthly'],
] as const;
const UNAVAILABLE = 'OpenCode Go limits unavailable; check OpenCode login and connectivity';

export interface OpencodeQuotaResult {
  rows: ClaudeQuotaRow[];
  error: string | null;
}

export interface ReadOpencodeQuotaOptions {
  subscription: Subscription;
  baseEnv?: NodeJS.ProcessEnv;
  getPath?: () => Promise<string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchUsage?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resetTime(value: unknown): string | null {
  // The standalone CLI sends epoch milliseconds. Accept ISO dates as well.
  const time = typeof value === 'number' && value > 0 ? value
    : typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value)
    : NaN;
  const date = new Date(time);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function parseGoMeters(go: unknown): ClaudeQuotaRow[] {
  if (!isRecord(go)) return [];
  const rows = WINDOWS.map(([key, label]) => {
    const meter = go[key];
    if (!isRecord(meter)) return { key, label, leftPct: null, reset: null };
    const percent = meter.percent;
    const limited = meter.limited === true || meter.status === 'rate-limited';
    const leftPct = typeof percent === 'number' && percent >= 0 && percent <= 100
      ? limited ? 0 : 100 - percent
      : null;
    return { key, label, leftPct, reset: resetTime(meter.resetsAt) };
  });
  return rows.some((row) => row.leftPct !== null) ? rows : [];
}

export function parseOpencodeGoLimits(value: unknown): ClaudeQuotaRow[] {
  return isRecord(value) && isRecord(value.data) ? parseGoMeters(value.data.go) : [];
}

async function readUsageBody(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(chunk.value);
    }
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as unknown;
  } finally {
    reader.releaseLock();
  }
}

async function readKeyUsage(key: string, opts: ReadOpencodeQuotaOptions): Promise<ClaudeQuotaRow[]> {
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const response = await (opts.fetchUsage ?? fetch)(GO_USAGE_URL, {
    method: 'GET',
    headers: { Authorization: `Bearer ${key}` },
    redirect: 'error',
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel();
    return [];
  }
  const body = await readUsageBody(response);
  return isRecord(body) ? parseGoMeters(body.usage) : [];
}

export async function readOpencodeQuota(opts: ReadOpencodeQuotaOptions): Promise<OpencodeQuotaResult> {
  const unavailable = { rows: [], error: UNAVAILABLE };
  if (opts.signal?.aborted) return unavailable;
  const baseEnv = opts.baseEnv ?? process.env;
  try {
    // The CLI uses the signed-in workspace even if a different key is set.
    const key = opts.subscription.env.OPENCODE_API_KEY;
    if (key !== undefined) {
      const rows = key.trim() ? await readKeyUsage(key.trim(), opts) : [];
      return rows.length ? { rows, error: null } : unavailable;
    }
    const selectedDataDir = opts.subscription.env.XDG_DATA_HOME
      ?? (opts.subscription.id === 'opencode' ? '~/.local/share' : undefined);
    if (selectedDataDir === undefined) {
      return { rows: [], error: 'OpenCode Go limits unavailable; set XDG_DATA_HOME for this subscription' };
    }
    if ((!selectedDataDir.startsWith('/') && !selectedDataDir.startsWith('~/')) || /[\x00-\x1f\x7f]/u.test(selectedDataDir)) {
      return unavailable;
    }
    let pathValue: string;
    try {
      pathValue = await (opts.getPath ?? loginPath)();
    } catch {
      pathValue = baseEnv.PATH ?? '';
    }
    if (opts.signal?.aborted) return unavailable;

    const homeDir = baseEnv.HOME || os.homedir();
    const env = buildChildEnv(baseEnv, opts.subscription, {
      path: pathValue,
      homeDir,
    });
    env.XDG_DATA_HOME = expandHome(selectedDataDir, homeDir);
    delete env.OPENCODE_DB;
    env.OPENCODE_DISABLE_PROJECT_CONFIG = '1';
    env.OPENCODE_DISABLE_AUTOUPDATE = '1';
    const binary = baseEnv.AI_ORCHESTRATOR_OPENCODE_QUOTA_BIN || 'opencode';
    return await new Promise((resolve) => {
      const child = execFile(binary, ['api', '--standalone', 'GET', LIMITS_PATH], {
        env,
        shell: false,
        timeout: opts.timeoutMs ?? TIMEOUT_MS,
        killSignal: 'SIGKILL',
        maxBuffer: MAX_RESPONSE_BYTES,
        ...(opts.signal ? { signal: opts.signal } : {}),
      }, (error, stdout) => {
        if (error) {
          resolve(unavailable);
          return;
        }
        try {
          const rows = parseOpencodeGoLimits(JSON.parse(stdout) as unknown);
          resolve(rows.length ? { rows, error: null } : unavailable);
        } catch {
          resolve(unavailable);
        }
      });
      child.stdin?.end();
    });
  } catch {
    return unavailable;
  }
}
