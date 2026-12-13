import type { RepoInfo, Settings } from '../../shared/types.js';
import type { ImplRunner } from './implRunner.js';

export interface CliRoutesContext {
  runImpl: ImplRunner;
  runAi: ImplRunner;
  canonicalDataDir?: string;
  listRepos: () => Promise<RepoInfo[]>;
  readSettings: () => Promise<Settings>;
  firstLaunch: boolean;
  getBaseEnv: () => NodeJS.ProcessEnv;
  getPath: () => Promise<string>;
  getPort: () => number;
}

export async function findCliRepo(context: CliRoutesContext, raw: unknown): Promise<RepoInfo | null> {
  if (typeof raw !== 'string' || !raw) return null;
  return (await context.listRepos()).find((repo) => repo.path === raw) ?? null;
}

export function cliFailure(result: Awaited<ReturnType<ImplRunner>>): { error: string; code: number | string } {
  const output = result.stderr.trim() || result.stdout.trim();
  const tail = output.split(/\r?\n/).slice(-12).join('\n').slice(-4000);
  return { error: [result.error, tail].filter(Boolean).join('\n') || 'CLI command failed.', code: result.code };
}
