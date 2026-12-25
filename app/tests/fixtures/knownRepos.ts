import type { KnownRepo } from '../../server/repos/discover.js';
import type { RepoInfo } from '../../shared/types.js';

export function knownRepoIn(repos: RepoInfo[], repoPath: string): KnownRepo | null {
  const repo = repos.find((entry) => entry.path === repoPath);
  return repo ? { path: repo.path, isGitRepo: repo.isGitRepo !== false } : null;
}
