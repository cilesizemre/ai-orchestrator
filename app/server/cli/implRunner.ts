import { execFile, spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { loginPath } from '../env/loginPath.js';

const execFileAsync = promisify(execFile);
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_BUFFER_BYTES = 2 * 1024 * 1024;

interface ImplRunnerContext {
  aiHome: string | null;
  stateRoot: string;
  rootsFile?: string;
  dataDir?: string;
  getPath?: () => Promise<string>;
  getBaseEnv?: () => NodeJS.ProcessEnv;
}

interface ImplBaseOptions {
  cwd?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

interface ImplRunOptions extends ImplBaseOptions {
  runToEnd?: boolean;
}

interface ImplRunResult {
  code: number | string;
  stdout: string;
  stderr: string;
  error: string | null;
}

export type ImplRunner = (args: string[], options?: ImplRunOptions) => Promise<ImplRunResult>;

interface ImplStreamOptions extends ImplBaseOptions {
  signal: AbortSignal;
  onOutput: (stream: 'stdout' | 'stderr', text: string) => void;
}

type ImplStreamResult = Pick<ImplRunResult, 'code' | 'error'>;
type ImplStreamRunner = (args: string[], options: ImplStreamOptions) => Promise<ImplStreamResult>;

// A following CLI command launches helpers such as sleep and jq. They share its process group.
const USE_PROCESS_GROUP = process.platform !== 'win32';

function stopProcess(child: ChildProcess | undefined): void {
  if (!child?.pid) return;
  if (USE_PROCESS_GROUP) {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ESRCH') return;
    }
  }
  child.kill('SIGKILL');
}

export function createImplRunner(context: ImplRunnerContext): ImplRunner & { stream: ImplStreamRunner } {
  return createCliRunner(context, 'impl', DEFAULT_TIMEOUT_MS);
}

export function createAiRunner(context: ImplRunnerContext): ImplRunner {
  return createCliRunner(context, 'ai', 30_000);
}

function createCliRunner(context: ImplRunnerContext, command: 'ai' | 'impl', defaultTimeoutMs: number) {
  const executable = context.aiHome === null ? null : path.resolve(context.aiHome, 'bin', command);
  const stateRoot = path.resolve(context.stateRoot);
  const rootsFile = context.rootsFile ? path.resolve(context.rootsFile) : null;
  const resolveEnv = async (overrides: NodeJS.ProcessEnv | undefined): Promise<NodeJS.ProcessEnv> => {
    const toolPath = overrides?.PATH ?? await (context.getPath ?? loginPath)();
    return {
      ...(overrides ?? context.getBaseEnv?.() ?? process.env),
      PATH: toolPath,
      AI_ORCHESTRATOR_STATE_ROOT: stateRoot,
      ...(rootsFile ? { AI_ORCHESTRATOR_ROOTS_FILE: rootsFile } : {}),
      ...(context.dataDir ? { AI_ORCHESTRATOR_DATA_DIR: context.dataDir } : {}),
    };
  };
  const missingHome = { code: 'ENOENT', error: 'ai-orchestrator home not found.' };

  const run: ImplRunner = async (args, options = {}) => {
    if (!executable) {
      return { ...missingHome, stdout: '', stderr: '' };
    }
    try {
      const { stdout, stderr } = await execFileAsync(executable, args, {
        cwd: options.cwd,
        env: await resolveEnv(options.env),
        shell: false,
        timeout: options.runToEnd ? 0 : options.timeoutMs ?? defaultTimeoutMs,
        maxBuffer: options.runToEnd ? Infinity : MAX_BUFFER_BYTES,
      });
      return { code: 0, stdout, stderr, error: null };
    } catch (cause) {
      const err = cause as {
        code?: string | number;
        stdout?: string;
        stderr?: string;
        killed?: boolean;
        signal?: string;
      };
      const code = err.code ?? err.signal ?? 'EXEC_ERROR';
      const error = err.killed
        ? `${command} exceeded the time limit.`
        : typeof code === 'number' ? null : `Could not complete the ${command} command.`;
      return { code, stdout: err.stdout ?? '', stderr: err.stderr ?? '', error };
    }
  };

  const stream: ImplStreamRunner = async (args, options) => {
    if (!executable) return missingHome;

    return new Promise<ImplStreamResult>((resolve) => {
      let child: ChildProcess | undefined;
      let settled = false;
      let bytes = 0;

      const finish = (result: ImplStreamResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal.removeEventListener('abort', abort);
        resolve(result);
      };
      const stop = (result: ImplStreamResult): void => {
        if (settled) return;
        finish(result);
        stopProcess(child);
      };
      const abort = (): void => stop({ code: 'ABORT_ERR', error: 'impl command canceled.' });
      const timer = setTimeout(
        () => stop({ code: 'TIMEOUT', error: 'The stage log exceeded the time limit.' }),
        options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      );

      if (options.signal.aborted) {
        abort();
        return;
      }
      options.signal.addEventListener('abort', abort, { once: true });

      void resolveEnv(options.env).then((env) => {
        if (settled) return;
        const subprocess = spawn(executable, args, {
          cwd: options.cwd,
          env,
          shell: false,
          detached: USE_PROCESS_GROUP,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        child = subprocess;
        subprocess.once('error', (error) => {
          finish({ code: (error as NodeJS.ErrnoException).code ?? 'EXEC_ERROR', error: 'Could not start impl.' });
        });
        subprocess.once('close', (code, signal) => {
          child = undefined;
          finish({ code: code ?? signal ?? 'EXEC_ERROR', error: signal ? `impl was stopped (${signal}).` : null });
        });
        for (const channel of ['stdout', 'stderr'] as const) {
          subprocess[channel].setEncoding('utf8').on('data', (chunk: string) => {
            if (settled) return;
            bytes += Buffer.byteLength(chunk);
            if (bytes > MAX_BUFFER_BYTES) {
              stop({ code: 'OUTPUT_LIMIT', error: 'The stage log exceeded the 2 MiB output limit.' });
              return;
            }
            options.onOutput(channel, chunk);
          });
        }
      }).catch(() => finish({ code: 'EXEC_ERROR', error: 'Could not start impl.' }));
    });
  };

  return Object.assign(run, { stream });
}
