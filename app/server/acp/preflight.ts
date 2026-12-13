import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isActiveCoordinator, type CoordinatorBackend, type PreflightResult, type Subscription } from '../../shared/types.js';
import { loginPath } from '../env/loginPath.js';
import { buildChildEnv } from '../subscriptions/childEnv.js';
import { shellQuote } from '../subscriptions/shellQuote.js';
import { codexChatGptEnv, resolveCodexAcpEntry, resolveCodexBinary } from './codexRuntime.js';

export type { PreflightResult };

export type CoordinatorSubscription = Subscription & { backend: CoordinatorBackend };

interface PreflightContext {
  env: Record<string, string>;
  resolvedPath: string;
  homeDir: string;
  timeoutMs: number;
}

export interface PreflightOptions {
  getPath?: () => Promise<string>;
  baseEnv?: NodeJS.ProcessEnv;
  codexAcpEntry?: string;
  codexBinary?: string;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
// Match agy authentication failure phrases in CLI output.
const AGY_AUTH_REQUIRED_RE = /authentication required|not logged in|login required/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function findExecutableOnPath(name: string, pathEnv: string): Promise<string | null> {
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) {
      continue;
    }
    const candidate = path.join(dir, name);
    try {
      const stat = await fs.stat(candidate);
      if (!stat.isFile()) {
        continue;
      }
      await fs.access(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

function runCommand(
  file: string,
  args: string[],
  opts: { cwd?: string; env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<{ ok: boolean; stdout: string; stderr: string; code?: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      file,
      args,
      {
        cwd: opts.cwd,
        env: opts.env,
        shell: false,
        timeout: opts.timeoutMs,
        maxBuffer: 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          const code = (err as NodeJS.ErrnoException).code;
          resolve({ ok: false, stdout, stderr, ...(typeof code === 'string' ? { code } : {}) });
          return;
        }
        resolve({ ok: true, stdout, stderr });
      },
    );
    child.stdin?.end();
  });
}

async function preflightAgy(ctx: PreflightContext): Promise<PreflightResult> {
  const agyBin = await findExecutableOnPath('agy', ctx.resolvedPath);
  if (!agyBin) {
    return {
      ok: false,
      problem: 'agy CLI not found on PATH',
      fix: 'agy acp --login',
    };
  }

  const res = await runCommand(agyBin, ['-p', '/usage', '--output-format', 'json', '--print-timeout', '10s'], {
    cwd: ctx.homeDir,
    env: ctx.env,
    timeoutMs: ctx.timeoutMs,
  });

  const combined = `${res.stdout}\n${res.stderr}`;
  if (AGY_AUTH_REQUIRED_RE.test(combined)) {
    return {
      ok: false,
      problem: 'agy is not logged in',
      fix: 'agy acp --login',
    };
  }

  if (res.ok) {
    try {
      const parsed: unknown = JSON.parse(res.stdout.trim());
      if (isRecord(parsed) && parsed.status === 'SUCCESS') {
        return { ok: true };
      }
    } catch {
    }
  }

  return {
    ok: false,
    problem: 'agy is not logged in',
    fix: 'agy acp --login',
  };
}

async function preflightCodex(ctx: PreflightContext, opts?: PreflightOptions): Promise<PreflightResult> {
  let entry: string;
  let binary: string;
  try {
    entry = opts?.codexAcpEntry ?? resolveCodexAcpEntry();
    binary = opts?.codexBinary ?? resolveCodexBinary();
    await fs.access(entry, fs.constants.R_OK);
    await fs.access(binary, fs.constants.X_OK);
  } catch {
    return { ok: false, problem: 'Codex ACP runtime not found', fix: 'npm --prefix app ci' };
  }
  const env = codexChatGptEnv(ctx.env);
  const result = await runCommand(binary, ['-c', 'forced_login_method="chatgpt"', '-c', 'model_provider="openai"', 'login', 'status'], { env, timeoutMs: ctx.timeoutMs });
  // login status is deliberately read-only; do not read credentials or start a login flow here.
  if (result.ok && /^Logged in using ChatGPT\s*$/im.test(`${result.stdout}\n${result.stderr}`)) return { ok: true };
  const login = `${shellQuote(binary)} login`;
  const home = env.CODEX_HOME && shellQuote(env.CODEX_HOME);
  const fix = home ? `mkdir -p -m 700 ${home} && CODEX_HOME=${home} ${login}` : login;
  return { ok: false, problem: 'Codex requires your ChatGPT account', fix };
}

export async function preflight(sub: CoordinatorSubscription, opts?: PreflightOptions): Promise<PreflightResult> {
  if (!isActiveCoordinator(sub.backend)) {
    return { ok: false, problem: 'This coordinator is unavailable in this release', fix: 'Select Codex or Antigravity in Settings.' };
  }
  const baseEnv = opts?.baseEnv ?? process.env;
  if (baseEnv.AI_ORCHESTRATOR_FAKE_AGENT) {
    return { ok: true };
  }

  const resolvedPath = await (opts?.getPath ?? loginPath)();
  const homeDir = baseEnv.HOME || os.homedir();
  const ctx: PreflightContext = {
    env: buildChildEnv(baseEnv, sub, { path: resolvedPath, homeDir }),
    resolvedPath,
    homeDir,
    timeoutMs: opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  };

  if (sub.backend === 'codex') return preflightCodex(ctx, opts);
  return preflightAgy(ctx);
}
