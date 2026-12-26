import { execFile, spawn } from 'node:child_process';
import fs, { type FileHandle } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { promisify } from 'node:util';
import { loginPath } from '../env/loginPath.js';

const execFileAsync = promisify(execFile);
// Electron treats archives as virtual directories. Cleanup needs to unlink them as files.
const diskFs: typeof fs = process.versions.electron
  ? createRequire(import.meta.url)('original-fs').promises
  : fs;

export const UPDATE_WATCH_PATHS = ['app', 'config', 'claude-plugin'] as const;
export const UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000;
export const OUTPUT_TAIL_LINES = 20;

const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER = 2 * 1024 * 1024;
const BUILD_TIMEOUT_MS = 15 * 60 * 1000;
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const GIT_FLAGS = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'];

export interface BuildInfo {
  commit: string;
  builtAt: string;
}

export type CheckoutHistory = 'ahead' | 'diverged' | 'unknown';

export type UpdateCheckResult = {
  builtCommit: string;
  commitCount: number;
  changedFiles: string[];
} & (
  | { available: true; history: CheckoutHistory; headCommit: string }
  | { available: false; headCommit: string | null }
);

export interface BuildUpdateResult {
  ok: boolean;
  logPath: string;
  outputTail: string;
  appPath: string | null;
  error: string | null;
}

export interface UpdateDialogOptions {
  type?: 'none' | 'info' | 'error' | 'question' | 'warning';
  message: string;
  detail?: string;
  buttons: string[];
  defaultId?: number;
  cancelId?: number;
}

export interface UpdateController {
  start(): void;
  stop(): void;
  checkNow(options?: { interactive?: boolean }): Promise<void>;
}

export interface CheckForUpdateOptions {
  aiHome: string;
  builtCommit: string;
  getPath?: () => Promise<string>;
  baseEnv?: NodeJS.ProcessEnv;
  gitBin?: string;
}

export interface RunUpdateBuildOptions {
  aiHome: string;
  dataDir: string;
  approvedCommit: string;
  getPath?: () => Promise<string>;
  baseEnv?: NodeJS.ProcessEnv;
  gitBin?: string;
  npmBin?: string;
  bashBin?: string;
  tempBaseDir?: string;
}

export interface PromptTracker {
  shouldPrompt(commit: string): boolean;
  markPrompted(commit: string): void;
}

export interface UpdateControllerDeps {
  checkForUpdate: () => Promise<UpdateCheckResult>;
  runUpdateBuild: (check: Extract<UpdateCheckResult, { available: true }>) => Promise<BuildUpdateResult>;
  showDialog: (options: UpdateDialogOptions) => Promise<number>;
  openPath: (targetPath: string) => Promise<void>;
  setUpdating: (updating: boolean) => void;
  getActiveSessionCount: () => number;
  restartApp: (appPath: string | null) => Promise<void>;
  intervalMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function readBuildInfo(buildInfoPath: string): Promise<BuildInfo | null> {
  try {
    const raw = await fs.readFile(buildInfoPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return null;
    }
    if (typeof parsed.commit !== 'string' || !parsed.commit.trim()) {
      return null;
    }
    if (typeof parsed.builtAt !== 'string' || !parsed.builtAt.trim()) {
      return null;
    }
    return {
      commit: parsed.commit.trim(),
      builtAt: parsed.builtAt.trim(),
    };
  } catch {
    return null;
  }
}

export function tailLines(output: string, maxLines = OUTPUT_TAIL_LINES): string {
  const normalized = output.replaceAll('\r\n', '\n').replace(/\n+$/, '');
  if (!normalized) {
    return '';
  }
  const lines = normalized.split('\n');
  if (lines.length <= maxLines) {
    return lines.join('\n');
  }
  return lines.slice(lines.length - maxLines).join('\n');
}

export function createPromptTracker(): PromptTracker {
  const promptedCommits = new Set<string>();
  return {
    shouldPrompt(commit: string): boolean {
      return Boolean(commit) && !promptedCommits.has(commit);
    },
    markPrompted(commit: string): void {
      promptedCommits.add(commit);
    },
  };
}

async function runReadOnlyGit(
  gitBin: string,
  aiHome: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const { stdout } = await execFileAsync(
    gitBin,
    ['-C', aiHome, ...GIT_FLAGS, ...args],
    {
      shell: false,
      env,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
    },
  );
  return stdout;
}

async function gitSucceeds(
  gitBin: string,
  aiHome: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  try {
    await runReadOnlyGit(gitBin, aiHome, args, env);
    return true;
  } catch (error) {
    if (isRecord(error) && error.code === 1) return false;
    throw error;
  }
}

function updateEnvironment(baseEnv: NodeJS.ProcessEnv, resolvedPath: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(baseEnv).filter(([key]) => !key.startsWith('GIT_')));
  return { ...env, PATH: resolvedPath, GIT_NO_REPLACE_OBJECTS: '1' };
}

export async function checkForUpdate(opts: CheckForUpdateOptions): Promise<UpdateCheckResult> {
  const emptyResult = (headCommit: string | null): UpdateCheckResult => ({
    available: false,
    builtCommit: opts.builtCommit,
    headCommit,
    commitCount: 0,
    changedFiles: [],
  });

  if (!COMMIT_ID.test(opts.builtCommit)) {
    return emptyResult(null);
  }

  try {
    const resolvedPath = await (opts.getPath ?? loginPath)();
    const env = updateEnvironment(opts.baseEnv ?? process.env, resolvedPath);
    const gitBin = opts.gitBin ?? 'git';

    const headCommit = (await runReadOnlyGit(gitBin, opts.aiHome, ['rev-parse', '--verify', 'HEAD^{commit}'], env)).trim();
    if (!COMMIT_ID.test(headCommit)) return emptyResult(null);
    if (headCommit === opts.builtCommit) return emptyResult(headCommit);

    const isAncestor = (ancestor: string, descendant: string): Promise<boolean> =>
      gitSucceeds(gitBin, opts.aiHome, ['merge-base', '--is-ancestor', ancestor, descendant], env);

    const builtCommitKnown = await gitSucceeds(
      gitBin, opts.aiHome, ['rev-parse', '--verify', '--quiet', `${opts.builtCommit}^{commit}`], env,
    );
    if (!builtCommitKnown) {
      return {
        available: true,
        history: 'unknown',
        builtCommit: opts.builtCommit,
        headCommit,
        commitCount: 0,
        changedFiles: [],
      };
    }

    let history: CheckoutHistory = 'ahead';
    if (!await isAncestor(opts.builtCommit, headCommit)) {
      if (await isAncestor(headCommit, opts.builtCommit)) return emptyResult(headCommit);
      history = 'diverged';
    }

    const diffOut = await runReadOnlyGit(
      gitBin,
      opts.aiHome,
      ['diff', '--name-only', opts.builtCommit, headCommit, '--', ...UPDATE_WATCH_PATHS],
      env,
    );
    const changedFiles = diffOut
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    if (changedFiles.length === 0) {
      return emptyResult(headCommit);
    }

    const countOut = (
      await runReadOnlyGit(gitBin, opts.aiHome, ['rev-list', '--count', `${opts.builtCommit}..${headCommit}`], env)
    ).trim();
    const commitCount = Number(countOut);
    if (!/^\d+$/.test(countOut) || !Number.isSafeInteger(commitCount) || commitCount <= 0) return emptyResult(null);

    return {
      available: true,
      history,
      builtCommit: opts.builtCommit,
      headCommit,
      commitCount,
      changedFiles,
    };
  } catch {
    return emptyResult(null);
  }
}

async function runLoggedCommand(
  cmd: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  onChunk: (text: string) => void,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; error: string | null }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: { code: number | null; signal: NodeJS.Signals | null; error: string | null }): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    onChunk(`$ ${cmd} ${args.join(' ')}\n`);

    const child = spawn(cmd, args, {
      shell: false,
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    child.stdout?.on('data', (chunk: Buffer | string) => {
      onChunk(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      onChunk(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    });

    child.on('error', (err) => {
      onChunk(`${err.message}\n`);
      finish({ code: null, signal: null, error: err.message });
    });

    child.on('close', (code, signal) => {
      finish({
        code,
        signal,
        error: code === 0 ? null : `${cmd} exited with ${code === null ? `signal ${signal ?? 'unknown'}` : `code ${code}`}`,
      });
    });

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
      }
      onChunk('Build command timed out\n');
      finish({ code: null, signal: 'SIGTERM', error: 'Build command timed out' });
    }, BUILD_TIMEOUT_MS);
    timer.unref();
  });
}

async function findBuiltApp(tempOutDir: string): Promise<string | null> {
  const candidates = [`mac-${process.arch}`, 'mac-arm64', 'mac'];
  for (const subdir of candidates) {
    const candidate = path.join(tempOutDir, subdir, 'ai-orchestrator.app');
    try {
      const stat = await fs.stat(candidate);
      if (stat.isDirectory()) {
        return candidate;
      }
    } catch {
    }
  }

  try {
    const direct = path.join(tempOutDir, 'ai-orchestrator.app');
    const directStat = await fs.stat(direct);
    if (directStat.isDirectory()) {
      return direct;
    }
  } catch {
  }

  try {
    const entries = await fs.readdir(tempOutDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const nested = path.join(tempOutDir, entry.name, 'ai-orchestrator.app');
      try {
        const stat = await fs.stat(nested);
        if (stat.isDirectory()) {
          return nested;
        }
      } catch {
      }
    }
  } catch {
  }

  return null;
}

async function readPackagedBuildInfo(appPath: string): Promise<BuildInfo | null> {
  const resources = path.join(appPath, 'Contents', 'Resources');
  const archive = path.join(resources, 'app.asar');
  try {
    await fs.lstat(archive);
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') {
      return readBuildInfo(path.join(resources, 'app', 'dist', 'build-info.json'));
    }
    throw error;
  }
  // Electron's filesystem APIs can read files inside the package archive.
  return readBuildInfo(path.join(archive, 'dist', 'build-info.json'));
}

export async function runUpdateBuild(opts: RunUpdateBuildOptions): Promise<BuildUpdateResult> {
  const logPath = path.join(opts.dataDir, 'update-build.log');
  let logStream: ReturnType<FileHandle['createWriteStream']> | undefined;
  let logDone: Promise<void> | undefined;
  let scratchDir: string | undefined;
  let output = '';
  const appendOutput = (chunk: string): void => {
    output += chunk;
    logStream?.write(chunk);
  };
  const failure = (error: string): BuildUpdateResult => ({
    ok: false,
    logPath,
    outputTail: tailLines(output),
    appPath: null,
    error,
  });

  try {
    await fs.mkdir(opts.dataDir, { recursive: true });
    const logFile = await fs.open(logPath, 'w');
    logStream = logFile.createWriteStream();
    logDone = finished(logStream).catch(() => undefined);

    if (!COMMIT_ID.test(opts.approvedCommit)) throw new Error('The update has no valid approved commit.');
    scratchDir = await fs.mkdtemp(path.join(opts.tempBaseDir ?? os.tmpdir(), 'ai-orchestrator-update-'));
    const sourceDir = path.join(scratchDir, 'source');
    const outputDir = path.join(scratchDir, 'package');
    const resolvedPath = await (opts.getPath ?? loginPath)();
    const baseEnv = opts.baseEnv ?? process.env;
    const env = updateEnvironment(baseEnv, resolvedPath);
    const gitBin = opts.gitBin ?? 'git';
    const npmBin = opts.npmBin ?? 'npm';
    const bashBin = opts.bashBin ?? 'bash';
    const installedAppPath = path.join(baseEnv.HOME || os.homedir(), 'Applications', 'ai-orchestrator.app');

    const clone = await runLoggedCommand(
      gitBin,
      [...GIT_FLAGS, 'clone', '--local', '--no-checkout', '--', path.resolve(opts.aiHome), sourceDir],
      scratchDir, env, appendOutput,
    );
    if (clone.code !== 0) return failure(clone.error ?? 'Could not clone the update source');

    const checkout = await runLoggedCommand(
      gitBin, [...GIT_FLAGS, 'checkout', '--detach', opts.approvedCommit], sourceDir, env, appendOutput,
    );
    if (checkout.code !== 0) return failure(checkout.error ?? 'Could not check out the approved commit');

    const appDir = path.join(sourceDir, 'app');
    const ciRes = await runLoggedCommand(npmBin, ['ci', '--include=dev'], appDir, env, appendOutput);
    if (ciRes.code !== 0) return failure(ciRes.error ?? 'npm ci failed');

    const packageRes = await runLoggedCommand(
      npmBin,
      ['run', 'package', '--', `-c.directories.output=${outputDir}`],
      appDir,
      env,
      appendOutput,
    );
    if (packageRes.code !== 0) return failure(packageRes.error ?? 'npm run package failed');

    const builtAppPath = await findBuiltApp(outputDir);
    if (!builtAppPath) {
      throw new Error(`Packaged app bundle not found in ${outputDir}`);
    }
    const buildInfo = await readPackagedBuildInfo(builtAppPath);
    if (buildInfo?.commit !== opts.approvedCommit) {
      throw new Error(`Packaged app commit does not match ${opts.approvedCommit} (found ${buildInfo?.commit ?? 'no build info'}).`);
    }

    const installRes = await runLoggedCommand(
      bashBin, [path.join(appDir, 'scripts', 'install-app.sh'), builtAppPath], appDir, env, appendOutput,
    );
    if (installRes.code !== 0) return failure(installRes.error ?? 'install-app.sh failed');

    return {
      ok: true,
      logPath,
      outputTail: tailLines(output),
      appPath: installedAppPath,
      error: null,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    appendOutput(`${message}\n`);
    return failure(message);
  } finally {
    logStream?.end();
    await logDone;
    if (scratchDir) await diskFs.rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function updatePromptText(check: Extract<UpdateCheckResult, { available: true }>): { message: string; detail?: string } {
  if (check.history === 'unknown') {
    return {
      message: 'A new version of ai-orchestrator may be available. Update now?',
      detail: 'The commit this app was built from is not in your source checkout, so the app cannot tell what changed.',
    };
  }
  const unit = check.commitCount === 1 ? 'commit' : 'commits';
  const message = `A new version of ai-orchestrator is available (${check.commitCount} ${unit}). Update now?`;
  if (check.history === 'diverged') {
    return { message, detail: 'Your source checkout has diverged from the commit this app was built from.' };
  }
  return { message };
}

export function createUpdateController(deps: UpdateControllerDeps): UpdateController {
  const tracker = createPromptTracker();
  const intervalMs = deps.intervalMs ?? UPDATE_CHECK_INTERVAL_MS;
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;
  let pendingCheck: Promise<void> | null = null;
  let interactive = false;

  const runCheck = async (): Promise<void> => {
    try {
      const check = await Promise.resolve().then(() => deps.checkForUpdate()).catch(() => null);
      if (stopped) {
        return;
      }
      if (!check?.headCommit || !check.available) {
        if (interactive) {
          await deps.showDialog(check?.headCommit
            ? {
              type: 'info',
              message: 'ai-orchestrator is up to date.',
              detail: 'No update was found in your local source checkout.',
              buttons: ['OK'],
            }
            : {
              type: 'error',
              message: 'Could not check for updates',
              detail: 'Make sure the ai-orchestrator source checkout is available.',
              buttons: ['OK'],
            });
        }
        return;
      }
      if (!interactive && !tracker.shouldPrompt(check.headCommit)) {
        return;
      }
      tracker.markPrompted(check.headCommit);

      const promptChoice = await deps.showDialog({
        type: 'info',
        ...updatePromptText(check),
        buttons: ['Update', 'Later'],
        defaultId: 0,
        cancelId: 1,
      });
      if (stopped || promptChoice !== 0) {
        return;
      }

      deps.setUpdating(true);
      let buildResult: BuildUpdateResult;
      try {
        buildResult = await deps.runUpdateBuild(check);
      } finally {
        deps.setUpdating(false);
      }

      if (stopped) {
        return;
      }

      if (!buildResult.ok) {
        const errorChoice = await deps.showDialog({
          type: 'error',
          message: 'Update failed',
          detail: buildResult.outputTail || buildResult.error || 'Build failed.',
          buttons: ['OK', 'Open log'],
          defaultId: 0,
          cancelId: 0,
        });
        if (errorChoice === 1) {
          await deps.openPath(buildResult.logPath);
        }
        return;
      }

      const activeCount = deps.getActiveSessionCount();
      const readyChoice = await deps.showDialog({
        type: 'info',
        message: 'Update ready. Restart now?',
        detail:
          activeCount > 0
            ? `${activeCount} ${activeCount === 1 ? 'session is' : 'sessions are'} currently running or waiting.`
            : undefined,
        buttons: ['Restart', 'Later'],
        defaultId: 0,
        cancelId: 1,
      });
      if (stopped || readyChoice !== 0) {
        return;
      }

      const confirmCount = deps.getActiveSessionCount();
      if (confirmCount > 0) {
        const confirmChoice = await deps.showDialog({
          type: 'warning',
          message: 'Sessions are running or waiting. Restart anyway?',
          detail: `${confirmCount} ${confirmCount === 1 ? 'session is' : 'sessions are'} still active and will reopen as idle after restart.`,
          buttons: ['Restart', 'Cancel'],
          defaultId: 1,
          cancelId: 1,
        });
        if (stopped || confirmChoice !== 0) {
          return;
        }
      }

      await deps.restartApp(buildResult.appPath);
    } finally {
      pendingCheck = null;
      interactive = false;
    }
  };

  const checkNow: UpdateController['checkNow'] = (options) => {
    if (stopped) return Promise.resolve();
    interactive ||= options?.interactive === true;
    pendingCheck ??= runCheck();
    return pendingCheck;
  };

  const checkInBackground = (): void => {
    void checkNow().catch((error: unknown) => {
      process.stderr.write(`ai-orchestrator: update workflow failed: ${String(error)}\n`);
    });
  };

  return {
    start(): void {
      if (stopped || timer !== null) {
        return;
      }
      checkInBackground();
      timer = setInterval(checkInBackground, intervalMs);
      timer.unref();
    },
    stop(): void {
      stopped = true;
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },
    checkNow,
  };
}
