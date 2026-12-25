import type { RepoInfo, Settings } from '../../shared/types.js';
import type { KnownRepo } from '../repos/discover.js';
import type { ImplRunner } from './implRunner.js';

export interface CliRoutesContext {
  runImpl: ImplRunner;
  runAi: ImplRunner;
  canonicalDataDir?: string;
  listRepos: () => Promise<RepoInfo[]>;
  findRepo: (repoPath: string) => Promise<KnownRepo | null>;
  readSettings: () => Promise<Settings>;
  firstLaunch: boolean;
  getBaseEnv: () => NodeJS.ProcessEnv;
  getPath: () => Promise<string>;
  getPort: () => number;
}

export async function findCliRepo(context: CliRoutesContext, raw: unknown): Promise<KnownRepo | null> {
  if (typeof raw !== 'string' || !raw) return null;
  return context.findRepo(raw);
}

export function cliFailure(result: Awaited<ReturnType<ImplRunner>>): { error: string; code: number | string } {
  const output = result.stderr.trim() || result.stdout.trim();
  const tail = output.split(/\r?\n/).slice(-12).join('\n').slice(-4000);
  return { error: [result.error, tail].filter(Boolean).join('\n') || 'CLI command failed.', code: result.code };
}
