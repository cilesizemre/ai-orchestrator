import { execFile } from 'node:child_process';
import os from 'node:os';
import type { ClaudeQuotaRow, Subscription } from '../../shared/types.js';
import { codexChatGptEnv, resolveCodexBinary } from '../acp/codexRuntime.js';
import { loginPath } from '../env/loginPath.js';
import { buildChildEnv } from '../subscriptions/childEnv.js';

export interface CodexQuotaResult {
  rows: ClaudeQuotaRow[];
  error: string | null;
}

export interface ReadCodexQuotaOptions {
  subscription?: Subscription;
  baseEnv?: NodeJS.ProcessEnv;
  getPath?: () => Promise<string>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** This is the same public usage output available to CLI coordinators. */
export function parseCodexUsage(text: string): ClaudeQuotaRow[] {
  const rows = new Map<string, ClaudeQuotaRow>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^codex:\s+([a-zA-Z0-9_./-]+):\s+(unknown|\d+(?:\.\d+)?% left)(?:, resets (.+))?$/.exec(line.trim());
    if (!match) continue;
    const key = match[1]!;
    const pct = match[2] === 'unknown' ? null : Number.parseFloat(match[2]!);
    if (pct !== null && (!Number.isFinite(pct) || pct < 0 || pct > 100)) continue;
    const reset = match[3] && Number.isFinite(Date.parse(match[3])) ? new Date(match[3]).toISOString() : null;
    const label = key === 'five_hour' ? '5h' : key === 'seven_day' ? 'weekly' : key.replaceAll('_', ' ');
    rows.set(key, { key, label: `codex · ${label}`, leftPct: pct, reset });
  }
  return [...rows.values()];
}

export async function readCodexQuota(implBin: string | null, opts: ReadCodexQuotaOptions = {}): Promise<CodexQuotaResult> {
  if (!implBin) return { rows: [], error: 'impl not found; run install.sh' };
  try {
    const baseEnv = opts.baseEnv ?? process.env;
    let pathValue: string;
    try {
      pathValue = await (opts.getPath ?? loginPath)();
    } catch {
      pathValue = baseEnv.PATH ?? process.env.PATH ?? '';
    }
    const selectedEnv = opts.subscription
      ? buildChildEnv(baseEnv, opts.subscription, { path: pathValue, homeDir: baseEnv.HOME || os.homedir() })
      : { ...baseEnv, PATH: pathValue };
    const env = codexChatGptEnv(selectedEnv);
    // Match desktop sessions to the exact compatible runtime, rather than a PATH alias.
    env.CODEX_BIN = resolveCodexBinary();
    return await new Promise((resolve) => {
      const child = execFile(implBin, ['usage', 'codex'], {
        env,
        shell: false,
        timeout: opts.timeoutMs ?? 20_000,
        maxBuffer: 1024 * 1024,
        ...(opts.signal ? { signal: opts.signal } : {}),
      }, (err, stdout) => {
        const rows = parseCodexUsage(stdout);
        if (err) resolve({ rows: [], error: 'Codex plan limits unavailable; check codex login and connectivity' });
        else resolve({ rows, error: rows.length ? null : 'Codex plan limits unavailable' });
      });
      child.stdin?.end();
    });
  } catch {
    return { rows: [], error: 'Codex runtime unavailable; reinstall app dependencies' };
  }
}
