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
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  if (entries.some((entry) => entry.name === '.git')) {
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
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) {
      continue;
    }
    await walkDir(path.join(dir, entry.name), root, depth + 1, seen, found);
  }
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
  };
}

async function findRepoPaths(roots: string[]): Promise<DiscoveredPath[]> {
  const seen = new Set<string>();
  const found: DiscoveredPath[] = [];

  for (const root of roots) {
    await walkDir(root, root, 0, seen, found);
  }

  return found;
}

export async function discoverRepoPaths(roots: string[]): Promise<DiscoveredPath[]> {
  return findRepoPaths(await resolveAllowedRoots(roots));
}

export async function discoverRepos(roots: string[]): Promise<RepoInfo[]> {
  const allowedRoots = await resolveAllowedRoots(roots);
  const found = await findRepoPaths(allowedRoots);
  const results: RepoInfo[] = new Array<RepoInfo>(found.length);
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
  results.sort((a, b) => a.path.localeCompare(b.path));
  return results;
}
