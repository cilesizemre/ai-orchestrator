import { execFile } from 'node:child_process';
import type { Subscription } from '../../shared/types.js';

export interface ShellFailure {
  code?: number | string | null;
  signal?: string | null;
  killed?: boolean;
}

export const PRE_LAUNCH_TIMEOUT_MS = 30_000;

const STDERR_TAIL_LENGTH = 300;
const MIN_SECRET_LENGTH = 4;
const SECRET_MASK = '***';
const MAX_BUFFER = 1024 * 1024;

function failureReason(failure: ShellFailure, timeoutMs: number): string {
  if (failure.killed && typeof failure.code !== 'string') {
    return `timed out after ${timeoutMs / 1000}s`;
  }
  if (typeof failure.code === 'number') {
    return `exit code ${failure.code}`;
  }
  if (failure.signal) {
    return `signal ${failure.signal}`;
  }
  return typeof failure.code === 'string' ? failure.code : 'could not run';
}

function secretValues(env: Record<string, string>): string[] {
  return Object.values(env)
    .filter((value) => value.length >= MIN_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length);
}

function maskSecrets(text: string, secrets: string[]): string {
  return secrets.reduce((masked, secret) => masked.replaceAll(secret, SECRET_MASK), text);
}

function stderrTail(stderr: string, env: Record<string, string>): string {
  return maskSecrets(stderr.trim(), secretValues(env)).slice(-STDERR_TAIL_LENGTH).trim();
}

export function preLaunchFailureMessage(
  sub: Pick<Subscription, 'name' | 'env'>,
  failure: ShellFailure,
  stderr: string,
  timeoutMs = PRE_LAUNCH_TIMEOUT_MS,
): string {
  const summary = `Pre-launch command for "${sub.name}" failed (${failureReason(failure, timeoutMs)})`;
  const detail = stderrTail(stderr, sub.env);
  return detail ? `${summary}: ${detail}` : summary;
}

export function runPreLaunchCommand(
  sub: Pick<Subscription, 'name' | 'env'>,
  command: string,
  env: Record<string, string>,
  timeoutMs = PRE_LAUNCH_TIMEOUT_MS,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = execFile(
      '/bin/sh',
      ['-c', command],
      { env, shell: false, timeout: timeoutMs, maxBuffer: MAX_BUFFER },
      (err, _stdout, stderr) => {
        if (err) {
          reject(new Error(preLaunchFailureMessage(sub, err, stderr, timeoutMs)));
          return;
        }
        resolve();
      },
    );
    child.stdin?.end();
  });
}
