import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer, type RunningServer } from '../../server/index.js';
import { discoverRepos, findKnownRepo, type RepoInfo } from '../../server/repos/discover.js';
import { readRoots } from '../../server/repos/roots.js';

const execFileAsync = promisify(execFile);

async function initGitRepo(dir: string, branch = 'main'): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await execFileAsync('git', ['init', '-b', branch], { cwd: dir, shell: false });
  await fs.writeFile(path.join(dir, 'README.md'), 'hello\n', 'utf8');
  await execFileAsync('git', ['add', 'README.md'], { cwd: dir, shell: false });
  await execFileAsync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'],
    { cwd: dir, shell: false },
  );
}

function httpGetJson(port: number, reqPath: string, token: string): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('repo discovery and roots', () => {
  let tempDir: string;
  let fakeHome: string;
  let root1: string;
  let root2: string;
  let rootsFile: string;

  beforeAll(async () => {
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-repos-')));
    fakeHome = path.join(tempDir, 'home');
    root1 = path.join(fakeHome, 'projects');
    root2 = path.join(tempDir, 'extra-root');

    await fs.mkdir(root1, { recursive: true });
    await fs.mkdir(root2, { recursive: true });

    const repoA = path.join(root1, 'repo-a');
    await initGitRepo(repoA, 'main');
    await fs.writeFile(path.join(repoA, 'dirty.txt'), 'untracked\n', 'utf8');

    const nestedRepo = path.join(root1, 'group', 'repo-b');
    await initGitRepo(nestedRepo, 'main');

    const depth3Repo = path.join(root1, 'd1', 'd2', 'repo-c');
    await initGitRepo(depth3Repo, 'main');

    const tooDeepRepo = path.join(root1, 'd1', 'd2', 'd3', 'repo-too-deep');
    await initGitRepo(tooDeepRepo, 'main');

    const nodeModulesRepo = path.join(root1, 'node_modules', 'pkg-repo');
    await initGitRepo(nodeModulesRepo, 'main');

    const dotDirRepo = path.join(root1, '.hidden', 'secret-repo');
    await initGitRepo(dotDirRepo, 'main');

    const repoD = path.join(root2, 'repo-d');
    await initGitRepo(repoD, 'feature/demo');

    rootsFile = path.join(tempDir, 'roots');
    const missingRoot = path.join(tempDir, 'does-not-exist');
    await fs.writeFile(
      rootsFile,
      [
        '# comment line',
        '',
        '   ~/projects/   ',
        root2,
        missingRoot,
        'relative/path',
        '/',
        '',
      ].join('\n'),
      'utf8',
    );
  });

  afterAll(async () => {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('expands ~, ignores comments, missing roots, relative paths, and /', async () => {
    const roots = await readRoots(rootsFile, fakeHome);
    expect(roots).toEqual([root1, root2]);
  });

  it('returns empty array when roots file does not exist', async () => {
    const roots = await readRoots(path.join(tempDir, 'no-such-file'), fakeHome);
    expect(roots).toEqual([]);
  });

  it('discovers nested repos up to depth 3 and skips node_modules and dot dirs', async () => {
    const roots = await readRoots(rootsFile, fakeHome);
    const repos = await discoverRepos(roots);

    const byName = new Map(repos.map((r) => [r.name, r]));
    expect([...byName.keys()].sort()).toEqual(['repo-a', 'repo-b', 'repo-c', 'repo-d']);

    expect(byName.get('repo-a')).toEqual({
      path: path.join(root1, 'repo-a'),
      name: 'repo-a',
      branch: 'main',
      dirty: 1,
      root: root1,
      worktreeAllowed: true,
      isGitRepo: true,
    });
    expect(byName.get('repo-b')).toEqual({
      path: path.join(root1, 'group', 'repo-b'),
      name: 'repo-b',
      branch: 'main',
      dirty: 0,
      root: root1,
      worktreeAllowed: true,
      isGitRepo: true,
    });
    expect(byName.get('repo-c')).toEqual({
      path: path.join(root1, 'd1', 'd2', 'repo-c'),
      name: 'repo-c',
      branch: 'main',
      dirty: 0,
      root: root1,
      worktreeAllowed: true,
      isGitRepo: true,
    });
    expect(byName.get('repo-d')).toEqual({
      path: path.join(root2, 'repo-d'),
      name: 'repo-d',
      branch: 'feature/demo',
      dirty: 0,
      root: root2,
      worktreeAllowed: true,
      isGitRepo: true,
    });
  });

  it('checks the canonical worktree directory against every allowed root', async () => {
    const group = path.join(tempDir, 'worktree-group');
    const repo = path.join(group, 'direct-repo');
    await initGitRepo(repo);
    expect(await discoverRepos([repo])).toMatchObject([{ path: repo, root: repo, worktreeAllowed: false }]);
    expect(await discoverRepos([repo, group])).toMatchObject([{ path: repo, root: repo, worktreeAllowed: true }]);

    const outside = path.join(tempDir, 'worktrees-outside-group');
    await fs.mkdir(outside);
    await fs.symlink(outside, path.join(group, '.ai-worktrees'), 'dir');
    expect(await discoverRepos([group])).toMatchObject([{ path: repo, worktreeAllowed: false }]);
    expect(await discoverRepos([group, outside])).toMatchObject([
      { path: repo, worktreeAllowed: true },
      { path: outside, isGitRepo: false },
    ]);
  });

  it('lists plain non-Git roots and skips parent roots that contain Git repos', async () => {
    const plainRoot = path.join(tempDir, 'plain-root');
    await fs.mkdir(path.join(plainRoot, 'notes'), { recursive: true });
    expect(await discoverRepos([plainRoot])).toEqual([{
      path: plainRoot,
      name: 'plain-root',
      branch: '',
      dirty: 0,
      root: plainRoot,
      worktreeAllowed: false,
      isGitRepo: false,
    }]);

    const mixed = path.join(tempDir, 'mixed-root');
    const nested = path.join(mixed, 'nested');
    const plainSub = path.join(mixed, 'plain-sub');
    await initGitRepo(nested);
    await fs.mkdir(plainSub, { recursive: true });

    const repos = await discoverRepos([mixed, plainSub]);
    expect(repos).toEqual([
      {
        path: nested,
        name: 'nested',
        branch: 'main',
        dirty: 0,
        root: mixed,
        worktreeAllowed: true,
        isGitRepo: true,
      },
      {
        path: plainSub,
        name: 'plain-sub',
        branch: '',
        dirty: 0,
        root: plainSub,
        worktreeAllowed: false,
        isGitRepo: false,
      },
    ]);
    expect(repos.some((entry) => entry.path === mixed)).toBe(false);
    expect((await discoverRepos([root1])).some((entry) => entry.path === root1)).toBe(false);
  });

  it('finds one known repo or plain root with the same rules as discovery', async () => {
    const roots = await readRoots(rootsFile, fakeHome);
    const repoB = path.join(root1, 'group', 'repo-b');
    expect(await findKnownRepo(roots, repoB)).toEqual({ path: repoB, isGitRepo: true });
    for (const unknown of [
      path.join(root1, 'd1', 'd2', 'd3', 'repo-too-deep'),
      path.join(root1, 'node_modules', 'pkg-repo'),
      path.join(root1, '.hidden', 'secret-repo'),
      `${root1}/group/../group/repo-b`,
      root1,
      tempDir,
    ]) {
      expect(await findKnownRepo(roots, unknown)).toBeNull();
    }

    const plainRoot = path.join(tempDir, 'known-plain-root');
    await fs.mkdir(plainRoot, { recursive: true });
    expect(await findKnownRepo([plainRoot], plainRoot)).toEqual({ path: plainRoot, isGitRepo: false });

    const link = path.join(tempDir, 'repo-b-link');
    await fs.symlink(repoB, link, 'dir');
    expect(await findKnownRepo(roots, link)).toBeNull();
  });

  it('serves GET /api/repos over HTTP', async () => {
    const absRootsFile = path.join(tempDir, 'abs-roots');
    await fs.writeFile(absRootsFile, `${root1}\n${root2}\n`, 'utf8');
    const dataDir = path.join(tempDir, 'server-data');
    const server: RunningServer = await startServer({ dataDir, rootsFile: absRootsFile });
    try {
      const res = await httpGetJson(server.port, '/api/repos', server.token);
      expect(res.status).toBe(200);
      const repos = res.body as RepoInfo[];
      expect(repos.map((r) => r.name).sort()).toEqual(['repo-a', 'repo-b', 'repo-c', 'repo-d']);
    } finally {
      await server.close();
    }
  });
});
