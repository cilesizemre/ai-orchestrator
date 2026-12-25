import { execFile } from 'node:child_process';
import type { Dirent } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { RepoInfo } from '../../shared/types.js';
import { isWorktreeDirectoryAllowed, resolveAllowedRoots } from '../git/checkouts.js';

export type { RepoInfo };

const execFileAsync = promisify(execFile);
const MAX_DEPTH = 3;
const CONCURRENCY = 8;

interface DiscoveredPath {
  path: string;
  root: string;
}

async function walkDir(
  dir: string,
  root: string,
  depth: number,
  seen: Set<string>,
  found: DiscoveredPath[],
): Promise<boolean> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return false;
  }

  let foundGit = false;
  if (entries.some((entry) => entry.name === '.git')) {
    foundGit = true;
    let realPath = dir;
    try {
      realPath = await fs.realpath(dir);
    } catch {
      realPath = dir;
    }
    if (!seen.has(realPath)) {
      seen.add(realPath);
      found.push({ path: realPath, root });
    }
  }

  if (depth >= MAX_DEPTH) {
    return foundGit;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) {
      continue;
    }
    if (await walkDir(path.join(dir, entry.name), root, depth + 1, seen, found)) {
      foundGit = true;
    }
  }
  return foundGit;
}

async function inspectRepo(repoPath: string, root: string, allowedRoots: string[]): Promise<RepoInfo> {
  let branch = '';
  let dirty = 0;

  try {
    const { stdout } = await execFileAsync(
      'git',
      [
        '-C',
        repoPath,
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.hooksPath=/dev/null',
        'status',
        '--porcelain=v2',
        '--branch',
      ],
      { shell: false },
    );

    let head = '';
    let oid = '';
    for (const rawLine of stdout.split('\n')) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (!line) {
        continue;
      }
      if (line.startsWith('# branch.head ')) {
        head = line.slice('# branch.head '.length);
      } else if (line.startsWith('# branch.oid ')) {
        oid = line.slice('# branch.oid '.length);
      } else if (!line.startsWith('# ')) {
        dirty += 1;
      }
    }

    if (head === '(detached)') {
      branch = oid && oid !== '(initial)' ? oid.slice(0, 7) : 'HEAD';
    } else {
      branch = head;
    }
  } catch {
    branch = '';
    dirty = 0;
  }

  return {
    path: repoPath,
    name: path.basename(repoPath),
    branch,
    dirty,
    root,
    worktreeAllowed: await isWorktreeDirectoryAllowed(repoPath, allowedRoots),
    isGitRepo: true,
  };
}

interface RootScan {
  allowedRoots: string[];
  found: DiscoveredPath[];
  plainRoots: string[];
}

async function scanRoots(roots: string[]): Promise<RootScan> {
  const allowedRoots = await resolveAllowedRoots(roots);
  const seen = new Set<string>();
  const found: DiscoveredPath[] = [];
  const plainRoots: string[] = [];

  for (const root of allowedRoots) {
    const hasGitRepo = await walkDir(root, root, 0, seen, found);
    if (!hasGitRepo && !seen.has(root)) {
      seen.add(root);
      plainRoots.push(root);
    }
  }

  return { allowedRoots, found, plainRoots };
}

export interface KnownRepo {
  path: string;
  isGitRepo: boolean;
}

export async function findKnownRepo(roots: string[], repoPath: string): Promise<KnownRepo | null> {
  const { found, plainRoots } = await scanRoots(roots);
  if (found.some((entry) => entry.path === repoPath)) {
    return { path: repoPath, isGitRepo: true };
  }
  return plainRoots.includes(repoPath) ? { path: repoPath, isGitRepo: false } : null;
}

export async function discoverRepos(roots: string[]): Promise<RepoInfo[]> {
  const { allowedRoots, found, plainRoots } = await scanRoots(roots);

  const results: RepoInfo[] = new Array<RepoInfo>(found.length + plainRoots.length);
  let cursor = 0;

  const workers = Array.from({ length: Math.min(CONCURRENCY, found.length) }, async () => {
    while (cursor < found.length) {
      const index = cursor;
      cursor += 1;
      const item = found[index];
      if (item) {
        results[index] = await inspectRepo(item.path, item.root, allowedRoots);
      }
    }
  });

  await Promise.all(workers);

  plainRoots.forEach((root, index) => {
    results[found.length + index] = {
      path: root,
      name: path.basename(root),
      branch: '',
      dirty: 0,
      root,
      worktreeAllowed: false,
      isGitRepo: false,
    };
  });

  results.sort((a, b) => a.path.localeCompare(b.path));
  return results;
}
