import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startServer, type RunningServer, type StartServerOptions } from '../../server/index.js';
import { createRootsWriter, defaultRootsFile, readRoots } from '../../server/repos/roots.js';

const runGit = promisify(execFile);
const aiHome = path.resolve(import.meta.dirname, '../../..');

describe('repository setup routes', () => {
  let directory: string;
  let repo: string;
  let homeDir: string;
  let options: StartServerOptions;
  let server: RunningServer | undefined;

  beforeEach(async () => {
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'repo-setup-test-')));
    repo = path.join(directory, 'workspace', 'example repo');
    homeDir = path.join(directory, 'home');
    await fs.mkdir(repo, { recursive: true });
    await fs.mkdir(homeDir);
    options = {
      dataDir: path.join(directory, 'data'),
      stateRoot: path.join(directory, 'state'),
      baseEnv: { HOME: homeDir },
      getPath: async () => '/usr/bin:/bin',

      quotaImplBin: '/usr/bin/true',
      aiHome,
    };
    await runGit('git', ['init', '-b', 'main'], { cwd: repo });
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    await fs.rm(directory, { force: true, recursive: true });
  });

  function url(): string {
    return `http://127.0.0.1:${server!.port}`;
  }

  async function request(route: string, init: RequestInit = {}, authenticated = true): Promise<Response> {
    return fetch(url() + '/api/repos' + route, {
      ...init,
      headers: { ...(authenticated ? { Authorization: `Bearer ${server!.token}` } : {}), ...init.headers },
    });
  }

  function pick(origin?: string, body: Record<string, string> = {}, authenticated = true) {
    return request('/choose-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) },
      body: JSON.stringify(body),
    }, authenticated);
  }

  it('reports the resolved browser roots path and keeps folder selection unavailable', async () => {
    const rootsFile = path.join(directory, 'custom roots');
    server = await startServer({ ...options, baseEnv: { HOME: homeDir, AI_ORCHESTRATOR_ROOTS_FILE: rootsFile } });
    expect((await request('/setup', {}, false)).status).toBe(401);
    expect(await (await request('/setup')).json()).toEqual({ rootsFile, canChooseFolder: false, roots: [] });
    expect((await pick(url())).status).toBe(404);
    await expect(fs.access(rootsFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('accepts only a native selection from the app origin and refreshes discovery after appending it', async () => {
    const rootsFile = defaultRootsFile(homeDir);
    const rootsTarget = path.join(directory, 'actual roots');
    const alias = path.join(directory, 'repo alias');
    const existing = '# saved roots\r\n# leave this line intact';
    await fs.mkdir(path.dirname(rootsFile), { recursive: true });
    await fs.writeFile(rootsTarget, existing);
    await fs.symlink(rootsTarget, rootsFile);
    await fs.symlink(repo, alias);
    const chooser = vi.fn<() => Promise<string | null>>().mockResolvedValue(null);
    server = await startServer({ ...options, chooseFolder: chooser });

    expect(await (await request('/setup')).json()).toEqual({ rootsFile, canChooseFolder: true, roots: [] });
    expect((await pick(url(), {}, false)).status).toBe(401);
    expect((await pick()).status).toBe(403);
    expect((await pick('https://elsewhere.test')).status).toBe(403);
    expect((await pick(url(), { path: directory })).status).toBe(400);
    expect(chooser).not.toHaveBeenCalled();
    expect(await (await pick(url())).json()).toEqual({ folder: null });
    expect(await fs.readFile(rootsTarget, 'utf8')).toBe(existing);

    chooser.mockResolvedValue(alias);
    const response = await pick(url());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ folder: repo, repos: [{ path: repo, root: repo, isGitRepo: true }], roots: [repo] });
    expect(await (await request('')).json()).toMatchObject([{ path: repo }]);
    expect((await pick(url())).status).toBe(200);
    expect(await fs.readlink(rootsFile)).toBe(rootsTarget);
    expect(await fs.readFile(rootsTarget, 'utf8')).toBe(`${existing}\r\n${repo}\r\n`);
  });

  it('chooses a plain non-Git folder, then removes roots preserving comments, CRLF, symlink, and mode', async () => {
    const rootsFile = defaultRootsFile(homeDir);
    const rootsTarget = path.join(directory, 'actual roots');
    const plain = path.join(directory, 'plain folder');
    await fs.mkdir(plain, { recursive: true });
    await fs.mkdir(path.dirname(rootsFile), { recursive: true });
    await fs.writeFile(rootsTarget, `# saved roots\r\n${repo}\r\n`);
    await fs.chmod(rootsTarget, 0o600);
    await fs.symlink(rootsTarget, rootsFile);
    const chooser = vi.fn<() => Promise<string | null>>().mockResolvedValue(plain);
    server = await startServer({ ...options, chooseFolder: chooser });

    const picked = await pick(url());
    expect(picked.status).toBe(200);
    expect(await picked.json()).toMatchObject({
      folder: plain,
      repos: [
        { path: plain, name: 'plain folder', branch: '', dirty: 0, root: plain, worktreeAllowed: false, isGitRepo: false },
        { path: repo, isGitRepo: true },
      ],
      roots: [repo, plain],
    });
    expect(await fs.readFile(rootsTarget, 'utf8')).toBe(`# saved roots\r\n${repo}\r\n${plain}\r\n`);

    const remove = (body: unknown, origin?: string, authenticated = true) => request('/roots', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) },
      body: JSON.stringify(body),
    }, authenticated);

    expect((await remove({ folder: repo }, url(), false)).status).toBe(401);
    expect((await remove({ folder: repo })).status).toBe(403);
    expect((await remove({ folder: repo }, 'https://elsewhere.test')).status).toBe(403);
    expect((await remove({}, url())).status).toBe(400);
    expect((await remove({ folder: '' }, url())).status).toBe(400);
    expect((await remove({ folder: repo, other: true }, url())).status).toBe(400);
    expect((await remove({ folder: 'relative/path' }, url())).status).toBe(400);
    expect(await fs.readFile(rootsTarget, 'utf8')).toBe(`# saved roots\r\n${repo}\r\n${plain}\r\n`);

    const missing = await remove({ folder: path.join(directory, 'missing-folder') }, url());
    expect(missing.status).toBe(200);
    expect(await missing.json()).toMatchObject({ roots: [repo, plain] });
    expect(await fs.readFile(rootsTarget, 'utf8')).toBe(`# saved roots\r\n${repo}\r\n${plain}\r\n`);

    const removed = await remove({ folder: repo }, url());
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({
      roots: [plain],
      repos: [{ path: plain, isGitRepo: false }],
    });
    expect(await fs.readlink(rootsFile)).toBe(rootsTarget);
    expect(await fs.readFile(rootsTarget, 'utf8')).toBe(`# saved roots\r\n${plain}\r\n`);
    expect((await fs.stat(rootsTarget)).mode & 0o777).toBe(0o600);

    const slugResponse = await request('/worktree-slug?' + new URLSearchParams({ repo: plain, slug: 'fix-bug' }));
    expect(slugResponse.status).toBe(400);
  });

  it('serializes additions, rejects incompatible paths and keeps existing roots intact', async () => {
    const filename = defaultRootsFile(homeDir);
    const other = path.join(directory, 'other');
    const withNewline = path.join(directory, 'trouble\nfolder');
    await fs.mkdir(other);
    await fs.mkdir(withNewline);
    const add = createRootsWriter(filename, homeDir);
    await expect(add('/')).rejects.toThrow('This folder cannot be added');
    await expect(add(withNewline)).rejects.toThrow('This folder cannot be added');
    await expect(add('relative')).rejects.toThrow('Choose an existing folder');
    await Promise.all([add(repo), add(other), add(repo)]);
    expect(await readRoots(filename, homeDir)).toEqual([repo, other]);
    expect(await fs.readFile(filename, 'utf8')).toBe(`${repo}\n${other}\n`);
    expect((await fs.stat(filename)).mode & 0o777).toBe(0o600);
  });

  it('checks only discovered repos and suggests the next slug across branch and directory collisions', async () => {
    const rootsFile = path.join(directory, 'roots');
    const parent = path.dirname(repo);
    const usedDir = path.join(parent, '.ai-worktrees', 'example repo-fix-bug-2');
    await fs.writeFile(rootsFile, parent + '\n');
    await fs.mkdir(usedDir, { recursive: true });
    await runGit('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'init'], { cwd: repo });
    await runGit('git', ['branch', 'ai/fix-bug'], { cwd: repo });

    server = await startServer({ ...options, rootsFile });
    const slug = (repo: string, slug: string) => request('/worktree-slug?' + new URLSearchParams({ repo, slug }));
    expect((await slug(parent, 'fix-bug')).status).toBe(400);
    expect((await slug(repo, '../bad')).status).toBe(400);
    expect(await (await slug(repo, 'fix-bug')).json()).toEqual({
      path: '../.ai-worktrees/example repo-fix-bug', suggestion: 'fix-bug-3',
    });
    expect(await (await slug(repo, 'new-name')).json()).toEqual({
      path: '../.ai-worktrees/example repo-new-name', suggestion: null,
    });
    expect(await fs.readdir(path.dirname(usedDir))).toEqual([path.basename(usedDir)]);
  });
});
