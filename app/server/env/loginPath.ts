import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const LOGIN_PATH_TIMEOUT_MS = 5_000;
const HOMEBREW_BIN = '/opt/homebrew/bin';

let cachedPath: Promise<string> | null = null;

function withStandardPaths(basePath: string): string {
  const entries: string[] = [];
  const seen = new Set<string>();
  const add = (dir: string): void => {
    if (!dir || seen.has(dir)) {
      return;
    }
    seen.add(dir);
    entries.push(dir);
  };

  for (const dir of basePath.split(path.delimiter)) {
    add(dir);
  }
  const home = process.env.HOME || os.homedir();
  add(path.join(home, '.local', 'bin'));
  add(HOMEBREW_BIN);

  return entries.join(path.delimiter);
}

function extractPathLine(stdout: string): string {
  const lines = stdout.replaceAll('\r', '\n').split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]?.trim() ?? '';
    if (trimmed) {
      return trimmed;
    }
  }
  return '';
}

export function readLoginPath(timeoutMs = LOGIN_PATH_TIMEOUT_MS): Promise<string> {
  const shell = process.env.SHELL || '/bin/zsh';
  const fallback = withStandardPaths(process.env.PATH ?? '');

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    const child = execFile(
      shell,
      ['-ilc', 'printf %s "$PATH"'],
      {
        shell: false,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 1024 * 1024,
      },
      (err, stdout) => {
        if (err) {
          finish(fallback);
          return;
        }
        const extracted = extractPathLine(stdout);
        finish(extracted ? withStandardPaths(extracted) : fallback);
      },
    );

    child.stdin?.end();

    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      try {
        child.kill('SIGKILL');
      } catch {
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      finish(fallback);
    }, timeoutMs);
    timer.unref();
  });
}

export function loginPath(): Promise<string> {
  if (!cachedPath) {
    cachedPath = readLoginPath();
  }
  return cachedPath;
}

export function resetLoginPathCache(): void {
  cachedPath = null;
}
