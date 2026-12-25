import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { WorktreeMergeFailure, WorktreeMergeSummary } from '../../shared/protocol.js';
import type { Checkout, SessionMeta, SessionStatus, WorktreeStatus } from '../../shared/types.js';
import { isValidWorktreeSlug, MAX_SLUG_LENGTH, slugBase, TRAILING_HYPHENS_RE } from '../../shared/slug.js';

const execFileAsync = promisify(execFile);
const GIT_READ_TIMEOUT_MS = 15_000;
const GIT_CHANGE_TIMEOUT_MS = 10 * 60_000;
const GIT_MAX_BUFFER = 2 * 1024 * 1024;
const ROOTS_FILE_LABEL = '~/.config/deepseek-impl/roots';

const LIVE_STATUSES = new Set<SessionStatus>(['starting', 'running', 'waiting']);

export interface ResolveCheckoutInput {
  repo: string;
  choice: { kind: 'current' } | { kind: 'worktree'; slug: string };
  roots: string[];
  liveSessions: SessionMeta[];
  env?: NodeJS.ProcessEnv;
}

export type WorktreeCheckout = Extract<Checkout, { kind: 'worktree' }>;
type PreparedWorktree = WorktreeCheckout & { initialCommit: string };
type PreparedCheckout = Extract<Checkout, { kind: 'current' }> | PreparedWorktree;

export interface CreatedWorktree {
  checkout: WorktreeCheckout;
  initialCommit: string;
  directory: { dev: bigint; ino: bigint; birthtimeNs: bigint };
}

export function slugify(text: string, taken?: Iterable<string>): string {
  const base = slugBase(text) || 'session';
  if (!taken) {
    return base;
  }

  const takenSet = taken instanceof Set ? taken : new Set(taken);
  if (!takenSet.has(base)) {
    return base;
  }

  let index = 2;
  while (true) {
    const suffix = `-${index}`;
    const maxBaseLen = Math.max(1, MAX_SLUG_LENGTH - suffix.length);
    const prefix = base.slice(0, maxBaseLen).replace(TRAILING_HYPHENS_RE, '') || 's';
    const candidate = `${prefix}${suffix}`;
    if (!takenSet.has(candidate)) {
      return candidate;
    }
    index += 1;
  }
}

export async function canonicalizePath(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  const missing: string[] = [];
  let current = resolved;

  while (true) {
    try {
      const real = await fs.realpath(current);
      return missing.length > 0 ? path.join(real, ...missing.reverse()) : real;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return resolved;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

function isPathUnderRoot(targetPath: string, rootPath: string): boolean {
  if (targetPath === rootPath) {
    return true;
  }
  const rel = path.relative(rootPath, targetPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export async function resolveAllowedRoots(roots: string[]): Promise<string[]> {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    if (!root) {
      continue;
    }
    try {
      const stat = await fs.stat(root);
      if (!stat.isDirectory()) {
        continue;
      }
      const real = await fs.realpath(root);
      if (!seen.has(real)) {
        seen.add(real);
        result.push(real);
      }
    } catch {
      continue;
    }
  }
  return result;
}

function isUnderAnyRoot(targetPath: string, realRoots: string[]): boolean {
  return realRoots.some((root) => isPathUnderRoot(targetPath, root));
}

async function execGit(args: string[], cwd: string, env: NodeJS.ProcessEnv | undefined, timeout: number): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: env ?? process.env,
    shell: false,
    timeout,
    maxBuffer: GIT_MAX_BUFFER,
  });
  return stdout;
}

function runGit(args: string[], cwd: string, env?: NodeJS.ProcessEnv): Promise<string> {
  return execGit(args, cwd, env, GIT_READ_TIMEOUT_MS);
}

function changeGit(args: string[], cwd: string, env?: NodeJS.ProcessEnv): Promise<string> {
  return execGit(args, cwd, env, GIT_CHANGE_TIMEOUT_MS);
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

async function branchExists(repo: string, branch: string, env?: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    await runGit(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repo, env);
    return true;
  } catch {
    return false;
  }
}

function worktreeDirectory(repo: string): string {
  return path.join(path.dirname(repo), '.ai-worktrees');
}

export function worktreePath(repo: string, slug: string): string {
  return path.join(worktreeDirectory(repo), `${path.basename(repo)}-${slug}`);
}

export async function isWorktreeDirectoryAllowed(repo: string, realRoots: string[]): Promise<boolean> {
  const directory = await canonicalizePath(worktreeDirectory(repo));
  return isUnderAnyRoot(directory, realRoots);
}

export async function listTakenWorktreeSlugs(repo: string, env?: NodeJS.ProcessEnv): Promise<Set<string>> {
  const taken = new Set<string>();
  let realRepo: string;
  try {
    realRepo = await fs.realpath(repo);
  } catch {
    return taken;
  }

  try {
    const out = await runGit(['for-each-ref', '--format=%(refname:short)', 'refs/heads/ai/'], realRepo, env);
    for (const rawLine of out.split('\n')) {
      const line = rawLine.trim();
      if (line.startsWith('ai/')) {
        taken.add(line.slice(3));
      }
    }
  } catch {
  }

  const repoName = path.basename(realRepo);
  const worktreesDir = path.join(path.dirname(realRepo), '.ai-worktrees');
  const prefix = `${repoName}-`;
  try {
    const entries = await fs.readdir(worktreesDir);
    for (const entry of entries) {
      if (entry.startsWith(prefix)) {
        taken.add(entry.slice(prefix.length));
      }
    }
  } catch {
  }

  return taken;
}

async function assertNoLiveSession(targetRealPath: string, liveSessions: SessionMeta[]): Promise<void> {
  for (const session of liveSessions) {
    if (!LIVE_STATUSES.has(session.status)) {
      continue;
    }
    const heldRealPath = await canonicalizePath(session.checkout.path);
    if (heldRealPath === targetRealPath) {
      throw new Error(`Checkout is already in use by live session "${session.title || session.id}"`);
    }
  }
}

export async function prepareCheckout(input: ResolveCheckoutInput): Promise<PreparedCheckout> {
  const realRoots = await resolveAllowedRoots(input.roots);
  const rootsFileLabel = input.env?.AI_ORCHESTRATOR_ROOTS_FILE || ROOTS_FILE_LABEL;

  let realRepo: string;
  try {
    const stat = await fs.stat(input.repo);
    if (!stat.isDirectory()) {
      throw new Error(`Repository path is not a directory: ${input.repo}`);
    }
    realRepo = await fs.realpath(input.repo);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Repository path is not a directory:')) {
      throw err;
    }
    throw new Error(`Repository path does not exist: ${input.repo}`);
  }

  if (!isUnderAnyRoot(realRepo, realRoots)) {
    throw new Error(`Repository path ${realRepo} is not under an allowed root in ${rootsFileLabel}`);
  }

  let isGitRepo = false;
  try {
    isGitRepo = (await runGit(['rev-parse', '--is-inside-work-tree'], realRepo, input.env)).trim() === 'true';
  } catch {
    isGitRepo = false;
  }

  if (input.choice.kind === 'current') {
    await assertNoLiveSession(realRepo, input.liveSessions);

    if (!isGitRepo) {
      return {
        kind: 'current',
        path: realRepo,
        branch: '',
      };
    }

    let branch = '';
    try {
      branch = (await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], realRepo, input.env)).trim();
    } catch {
      try {
        branch = (await runGit(['symbolic-ref', '--short', 'HEAD'], realRepo, input.env)).trim();
      } catch {
        throw new Error(`Failed to determine current git branch in ${realRepo}`);
      }
    }

    return {
      kind: 'current',
      path: realRepo,
      branch,
    };
  }

  if (!isGitRepo) {
    throw new Error(`Cannot create a worktree because ${realRepo} is not a git repository`);
  }

  const slug = input.choice.slug;
  if (!isValidWorktreeSlug(slug)) {
    throw new Error(`Invalid worktree slug: "${slug}"`);
  }

  const worktreeDir = worktreePath(realRepo, slug);
  const realWorktreeDir = await canonicalizePath(worktreeDir);

  if (!isUnderAnyRoot(realWorktreeDir, realRoots)) {
    throw new Error(`Worktree path ${realWorktreeDir} is not under an allowed root in ${rootsFileLabel}`);
  }

  await assertNoLiveSession(realWorktreeDir, input.liveSessions);

  if (await pathExists(worktreeDir)) {
    throw new Error(`Worktree directory already exists: ${realWorktreeDir}`);
  }

  let baseRef: string;
  try {
    baseRef = (await runGit(['symbolic-ref', '--quiet', 'HEAD'], realRepo, input.env)).trim();
  } catch {
    throw new Error('Cannot create a worktree from a detached HEAD; check out a branch first');
  }
  if (!baseRef.startsWith('refs/heads/')) {
    throw new Error('Cannot create a worktree from a detached HEAD; check out a branch first');
  }
  let initialCommit: string;
  try {
    initialCommit = (await runGit(['rev-parse', '--verify', `${baseRef}^{commit}`], realRepo, input.env)).trim();
  } catch {
    throw new Error('Cannot create a worktree before the repository has an initial commit');
  }

  const branch = `ai/${slug}`;
  if (await branchExists(realRepo, branch, input.env)) {
    throw new Error(`Branch already exists: ${branch}`);
  }

  const base = baseRef.slice('refs/heads/'.length);
  return { kind: 'worktree', path: realWorktreeDir, branch, base, repo: realRepo, initialCommit };
}

export async function createPreparedWorktree(plan: PreparedWorktree, env?: NodeJS.ProcessEnv): Promise<CreatedWorktree> {
  const { initialCommit, ...checkout } = plan;
  await fs.mkdir(path.dirname(checkout.path), { recursive: true });
  if (await pathExists(checkout.path)) {
    throw new Error(`Worktree directory already exists: ${checkout.path}`);
  }
  if (await branchExists(checkout.repo, checkout.branch, env)) {
    throw new Error(`Branch already exists: ${checkout.branch}`);
  }
  try {
    await changeGit(['worktree', 'add', '-b', checkout.branch, checkout.path, initialCommit], checkout.repo, env);
    const directory = await fs.lstat(checkout.path, { bigint: true });
    if (!directory.isDirectory() || (await fs.realpath(checkout.path)) !== checkout.path) {
      throw new Error('Git did not create the expected worktree directory');
    }
    return { checkout, initialCommit, directory };
  } catch (err) {
    const message = `Could not create worktree "${checkout.path}" on branch "${checkout.branch}". ${gitErrorDetail(err)}`;
    const cleanupError = await undoWorktreeAdd(checkout, initialCommit, env);
    throw new Error(cleanupError ? `${message} Cleanup failed: ${cleanupError}` : message, { cause: err });
  }
}

async function isRegisteredWorktree(repo: string, worktree: string, env?: NodeJS.ProcessEnv): Promise<boolean> {
  const list = await runGit(['worktree', 'list', '--porcelain', '-z'], repo, env);
  return list.split('\0').includes(`worktree ${worktree}`);
}

async function undoWorktreeAdd(checkout: WorktreeCheckout, initialCommit: string, env?: NodeJS.ProcessEnv): Promise<string | null> {
  try {
    if (await isRegisteredWorktree(checkout.repo, checkout.path, env)) {
      await changeGit(['worktree', 'remove', '--force', '--force', checkout.path], checkout.repo, env);
    } else {
      await fs.rm(checkout.path, { recursive: true, force: true });
    }
    if (await branchExists(checkout.repo, checkout.branch, env)) {
      await changeGit(['update-ref', '-d', `refs/heads/${checkout.branch}`, initialCommit], checkout.repo, env);
    }
    return null;
  } catch (err) {
    return gitErrorDetail(err);
  }
}

export async function resolveCheckout(input: ResolveCheckoutInput): Promise<Checkout> {
  const plan = await prepareCheckout(input);
  return plan.kind === 'current' ? plan : (await createPreparedWorktree(plan, input.env)).checkout;
}

export async function rollbackCreatedWorktree(created: CreatedWorktree, env?: NodeJS.ProcessEnv): Promise<void> {
  const { checkout, directory, initialCommit } = created;
  const ref = `refs/heads/${checkout.branch}`;
  const [stat, worktrees, changes] = await Promise.all([
    fs.lstat(checkout.path, { bigint: true }),
    runGit(['worktree', 'list', '--porcelain', '-z'], checkout.repo, env),
    runGit(['--no-optional-locks', 'status', '--porcelain', '-z', '--ignored', '-uall', '--ignore-submodules=none'], checkout.path, env),
  ]);
  const stillOwned = worktrees.split('\0\0').some((entry) => {
    const [location, head, branch, ...flags] = entry.split('\0');
    return location === `worktree ${checkout.path}` && head === `HEAD ${initialCommit}` &&
      branch === `branch ${ref}` && flags.length === 0;
  });
  if (!stillOwned || !stat.isDirectory() || stat.dev !== directory.dev || stat.ino !== directory.ino ||
      stat.birthtimeNs !== directory.birthtimeNs || changes.length > 0) {
    throw new Error('The worktree has changed since creation.');
  }
  await changeGit(['worktree', 'remove', checkout.path], checkout.repo, env);
  const remaining = await runGit(['worktree', 'list', '--porcelain', '-z'], checkout.repo, env);
  if (remaining.split('\0').includes(`branch ${ref}`)) {
    throw new Error('The branch is now checked out in another worktree.');
  }
  await changeGit(['update-ref', '-d', ref, initialCommit], checkout.repo, env);
}

export interface WorktreeMergeRefs {
  baseCommit: string;
  branchCommit: string;
}

export type MergeWorktreeResult =
  | { ok: true; commit: string }
  | { ok: true; nothingToMerge: true }
  | WorktreeMergeFailure;

const MERGE_PREVIEW_COMMIT_LIMIT = 10;
const CONFLICT_STATUS_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

function gitErrorDetail(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'stderr' in err && typeof err.stderr === 'string') {
    const trimmed = err.stderr.trim();
    if (trimmed) {
      return trimmed;
    }
  }
  return err instanceof Error ? err.message : String(err);
}

function parsePorcelainStatusZ(output: string): Array<{ xy: string; file: string }> {
  if (!output) {
    return [];
  }
  const parts = output.split('\0');
  const result: Array<{ xy: string; file: string }> = [];
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i];
    if (!entry || entry.length < 4) {
      continue;
    }
    const xy = entry.slice(0, 2);
    const file = entry.slice(3);
    if (file) {
      result.push({ xy, file });
    }
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      i += 1;
    }
  }
  return result;
}

async function getDirtyFiles(dir: string, env?: NodeJS.ProcessEnv): Promise<string[]> {
  const out = await runGit(['--no-optional-locks', 'status', '--porcelain', '-z', '-uall'], dir, env);
  return parsePorcelainStatusZ(out).map((entry) => entry.file);
}

async function hasMergeHead(repoDir: string, env?: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    await runGit(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], repoDir, env);
    return true;
  } catch {
    return false;
  }
}

async function getConflictingFiles(repoDir: string, env?: NodeJS.ProcessEnv): Promise<string[]> {
  const files = new Set<string>();
  try {
    const diffOut = await runGit(['diff', '--name-only', '--diff-filter=U', '-z'], repoDir, env);
    for (const entry of diffOut.split('\0')) {
      if (entry) {
        files.add(entry);
      }
    }
  } catch {
  }

  if (files.size === 0) {
    try {
      const statusOut = await runGit(['status', '--porcelain', '-z'], repoDir, env);
      for (const entry of parsePorcelainStatusZ(statusOut)) {
        if (CONFLICT_STATUS_CODES.has(entry.xy)) {
          files.add(entry.file);
        }
      }
    } catch {
    }
  }

  return [...files].sort();
}

async function readWorktreeMergeRefs(
  c: WorktreeCheckout,
  env?: NodeJS.ProcessEnv,
): Promise<WorktreeMergeFailure | { ok: true; refs: WorktreeMergeRefs }> {
  if (!c.branch || c.branch.startsWith('-')) {
    throw new Error(`Invalid worktree branch: "${c.branch}"`);
  }
  if (!c.base || c.base.startsWith('-')) {
    throw new Error(`Invalid base branch: "${c.base}"`);
  }

  const dirtyWorktree = await getDirtyFiles(c.path, env);
  if (dirtyWorktree.length > 0) {
    return { ok: false, reason: 'dirty-worktree', files: dirtyWorktree };
  }

  const currentBranch = (await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], c.repo, env)).trim();
  if (currentBranch !== c.base) {
    return { ok: false, reason: 'wrong-branch', files: [] };
  }

  const dirtyBase = await getDirtyFiles(c.repo, env);
  if (dirtyBase.length > 0) {
    return { ok: false, reason: 'dirty-base', files: dirtyBase };
  }
  if (await hasMergeHead(c.repo, env)) {
    return { ok: false, reason: 'merge-in-progress', files: [] };
  }

  const [base, branch] = await Promise.all([
    runGit(['rev-parse', '--verify', `refs/heads/${c.base}^{commit}`], c.repo, env),
    runGit(['rev-parse', '--verify', `refs/heads/${c.branch}^{commit}`], c.repo, env),
  ]);
  return { ok: true, refs: { baseCommit: base.trim(), branchCommit: branch.trim() } };
}

async function countUnmergedCommits(repo: string, range: string, env?: NodeJS.ProcessEnv): Promise<number> {
  const count = Number((await runGit(['rev-list', '--count', range, '--'], repo, env)).trim());
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error('Could not determine the number of unmerged commits');
  }
  return count;
}

export async function previewWorktreeMerge(
  c: WorktreeCheckout,
  env?: NodeJS.ProcessEnv,
): Promise<WorktreeMergeFailure | { ok: true; refs: WorktreeMergeRefs; summary: WorktreeMergeSummary }> {
  const snapshot = await readWorktreeMergeRefs(c, env);
  if (!snapshot.ok) return snapshot;

  const { baseCommit, branchCommit } = snapshot.refs;
  const range = `${baseCommit}..${branchCommit}`;
  const commitCount = await countUnmergedCommits(c.repo, range, env);
  const summary: WorktreeMergeSummary = {
    branch: c.branch,
    base: c.base,
    commitCount,
    changedFileCount: 0,
    commits: [],
  };
  if (commitCount > 0) {
    const [log, diff] = await Promise.all([
      runGit(['log', '-z', `--max-count=${MERGE_PREVIEW_COMMIT_LIMIT}`, '--format=%h%x00%s', range, '--'], c.repo, env),
      runGit(['diff', '--name-only', '--no-ext-diff', '--no-textconv', '-z', `${baseCommit}...${branchCommit}`, '--'], c.repo, env),
    ]);
    const fields = log.split('\0');
    for (let index = 0; index + 1 < fields.length; index += 2) {
      const hash = fields[index];
      if (hash) summary.commits.push({ hash, subject: fields[index + 1] ?? '' });
    }
    summary.changedFileCount = diff.split('\0').filter(Boolean).length;
  }
  return { ...snapshot, summary };
}

export async function mergeWorktree(
  c: WorktreeCheckout,
  env?: NodeJS.ProcessEnv,
  reviewedRefs?: WorktreeMergeRefs,
): Promise<MergeWorktreeResult> {
  const snapshot = await readWorktreeMergeRefs(c, env);
  if (!snapshot.ok) return snapshot;

  const { baseCommit, branchCommit } = snapshot.refs;
  if (reviewedRefs && (reviewedRefs.baseCommit !== baseCommit || reviewedRefs.branchCommit !== branchCommit)) {
    return { ok: false, reason: 'stale-preview', files: [] };
  }
  if (await countUnmergedCommits(c.repo, `${baseCommit}..${branchCommit}`, env) === 0) {
    return { ok: true, nothingToMerge: true };
  }

  try {
    await changeGit(['merge', '--no-ff', '--commit', '--no-squash', '--no-edit', '-m', `Merge branch '${c.branch}'`, branchCommit], c.repo, env);
  } catch (err) {
    const conflictFiles = await getConflictingFiles(c.repo, env);
    const merging = await hasMergeHead(c.repo, env);
    if (conflictFiles.length > 0 || merging) {
      await changeGit(['merge', '--abort'], c.repo, env);
      return { ok: false, reason: 'conflict', files: conflictFiles };
    }
    const detail = gitErrorDetail(err);
    throw new Error(detail ? `git merge failed: ${detail}` : 'git merge failed');
  }

  const commit = (await runGit(['rev-parse', 'HEAD'], c.repo, env)).trim();
  if (commit === baseCommit) return { ok: true, nothingToMerge: true };
  return { ok: true, commit };
}

export async function inspectWorktree(
  c: WorktreeCheckout,
  env?: NodeJS.ProcessEnv,
): Promise<WorktreeStatus> {
  if (!c.branch || c.branch.startsWith('-')) {
    throw new Error(`Invalid worktree branch: "${c.branch}"`);
  }
  if (!c.base || c.base.startsWith('-')) {
    throw new Error(`Invalid base branch: "${c.base}"`);
  }

  if ((await canonicalizePath(c.path)) === (await canonicalizePath(c.repo))) {
    return {
      isWorktree: false,
      exists: false,
      dirty: false,
      unmerged: false,
      dirtyFiles: [],
      unmergedCommits: 0,
    };
  }

  const dirExists = await pathExists(c.path);
  const hasBranch = await branchExists(c.repo, c.branch, env);
  const exists = dirExists || hasBranch;
  if (!exists) {
    return {
      isWorktree: true,
      exists: false,
      dirty: false,
      unmerged: false,
      dirtyFiles: [],
      unmergedCommits: 0,
    };
  }

  const dirtyFiles = dirExists ? await getDirtyFiles(c.path, env) : [];
  let unmergedCommits = 0;
  let checkoutUnmergedCommits: number | undefined;
  if (hasBranch) {
    const hasBase = await branchExists(c.repo, c.base, env);
    if (!hasBase) {
      unmergedCommits = 1;
    } else {
      try {
        unmergedCommits = await countUnmergedCommits(c.repo, `refs/heads/${c.base}..refs/heads/${c.branch}`, env);
        if (dirExists) checkoutUnmergedCommits = unmergedCommits;
      } catch {
        unmergedCommits = 1;
      }
    }
  }

  return {
    isWorktree: true,
    exists,
    dirty: dirtyFiles.length > 0,
    unmerged: unmergedCommits > 0,
    dirtyFiles,
    unmergedCommits,
    ...(checkoutUnmergedCommits === undefined ? {} : { checkoutUnmergedCommits }),
  };
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function worktreeRemovalBlocker(c: WorktreeCheckout, status: WorktreeStatus): string | null {
  if (status.dirty) {
    return `Worktree "${c.path}" has uncommitted changes in ${plural(status.dirtyFiles.length, 'file')}. Commit or discard them before removing it.`;
  }
  if (status.unmerged) {
    return `Branch "${c.branch}" is not fully merged into "${c.base}" (${plural(status.unmergedCommits, 'commit')}). Merge it before removing the worktree.`;
  }
  return null;
}

export async function assertWorktreeRemovable(c: WorktreeCheckout, env?: NodeJS.ProcessEnv): Promise<WorktreeStatus> {
  const status = await inspectWorktree(c, env);
  const blocker = worktreeRemovalBlocker(c, status);
  if (blocker) {
    throw new Error(blocker);
  }
  return status;
}

async function changeGitOrFail(args: string[], c: WorktreeCheckout, env: NodeJS.ProcessEnv | undefined, label: string): Promise<void> {
  try {
    await changeGit(args, c.repo, env);
  } catch (err) {
    const detail = gitErrorDetail(err);
    throw new Error(detail ? `${label} failed: ${detail}` : `${label} failed`);
  }
}

export async function removeWorktree(
  c: WorktreeCheckout,
  env?: NodeJS.ProcessEnv,
  opts?: { force?: boolean },
): Promise<void> {
  if (!c.branch || c.branch.startsWith('-')) {
    throw new Error(`Invalid worktree branch: "${c.branch}"`);
  }
  if ((await canonicalizePath(c.path)) === (await canonicalizePath(c.repo))) {
    throw new Error('Refusing to remove the main repository checkout');
  }

  const force = Boolean(opts?.force);
  if (!force) {
    await assertWorktreeRemovable(c, env);
  }
  if ((await pathExists(c.path)) || (await isRegisteredWorktree(c.repo, c.path, env))) {
    const args = force ? ['worktree', 'remove', '--force', c.path] : ['worktree', 'remove', c.path];
    await changeGitOrFail(args, c, env, 'git worktree remove');
  }
  if (await branchExists(c.repo, c.branch, env)) {
    await changeGitOrFail(['branch', '-D', c.branch], c, env, 'git branch -D');
  }
}
