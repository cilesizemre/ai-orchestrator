import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkForUpdate,
  createUpdateController,
  readBuildInfo,
  runUpdateBuild,
  tailLines,
  type BuildUpdateResult,
  type UpdateCheckResult,
  type UpdateDialogOptions,
} from '../../server/update/updater.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(repo: string, ...args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
}

function writeRepoFile(repo: string, relPath: string, content: string): void {
  const full = path.join(repo, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function createRepo(): { repo: string; initialCommit: string } {
  const repo = makeTempDir('updater-repo-');
  git(repo, 'init');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test User');
  writeRepoFile(repo, 'README.md', 'init\n');
  writeRepoFile(repo, 'app/package.json', '{"name":"test"}\n');
  writeRepoFile(repo, 'app/package-lock.json', '{"lockfileVersion":3}\n');
  writeRepoFile(repo, 'config/catalog.json', '{}\n');
  writeRepoFile(repo, 'claude-plugin/plugin.json', '{}\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'Initial commit');
  return { repo, initialCommit: git(repo, 'rev-parse', 'HEAD') };
}

function writeExecutable(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('readBuildInfo and tailLines', () => {
  it('reads valid build-info.json and ignores missing or invalid files', async () => {
    const dir = makeTempDir('build-info-');
    const missing = path.join(dir, 'missing.json');
    expect(await readBuildInfo(missing)).toBeNull();

    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, '{"commit":""}', 'utf8');
    expect(await readBuildInfo(bad)).toBeNull();

    const valid = path.join(dir, 'build-info.json');
    fs.writeFileSync(valid, JSON.stringify({ commit: 'abc123', builtAt: '2026-11-26T20:00:00Z' }), 'utf8');
    expect(await readBuildInfo(valid)).toEqual({ commit: 'abc123', builtAt: '2026-11-26T20:00:00Z' });
  });

  it('returns the last 20 non-trailing lines from build output', () => {
    const lines = Array.from({ length: 30 }, (_, idx) => `line-${idx + 1}`).join('\n') + '\n\n';
    const tail = tailLines(lines, 20);
    expect(tail.split('\n')).toEqual(Array.from({ length: 20 }, (_, idx) => `line-${idx + 11}`));
  });
});

describe('checkForUpdate', () => {
  const getPath = async (): Promise<string> => process.env.PATH ?? '';

  it('reports no update when HEAD matches builtCommit even with uncommitted changes', async () => {
    const { repo, initialCommit } = createRepo();
    writeRepoFile(repo, 'app/dirty.ts', 'export const x = 1;\n');

    const res = await checkForUpdate({ aiHome: repo, builtCommit: initialCommit, getPath });
    expect(res).toEqual({
      available: false,
      builtCommit: initialCommit,
      headCommit: initialCommit,
      commitCount: 0,
      changedFiles: [],
    });
  });

  it('reports no update when commits only touch paths outside app, config, and claude-plugin', async () => {
    const { repo, initialCommit } = createRepo();
    writeRepoFile(repo, 'README.md', 'updated docs\n');
    git(repo, 'add', 'README.md');
    git(repo, 'commit', '-m', 'Update README');
    const head = git(repo, 'rev-parse', 'HEAD');

    const res = await checkForUpdate({ aiHome: repo, builtCommit: initialCommit, getPath });
    expect(res.available).toBe(false);
    expect(res.headCommit).toBe(head);
    expect(res.changedFiles).toEqual([]);
  });

  it('fails the check for an unreadable checkout and offers an update when the built commit is missing', async () => {
    const { repo, initialCommit } = createRepo();
    const missingRepo = await checkForUpdate({ aiHome: path.join(repo, 'missing'), builtCommit: initialCommit, getPath });
    const missingCommit = await checkForUpdate({ aiHome: repo, builtCommit: '0'.repeat(40), getPath });

    expect(missingRepo).toMatchObject({ available: false, headCommit: null });
    expect(missingCommit).toEqual({
      available: true,
      history: 'unknown',
      builtCommit: '0'.repeat(40),
      headCommit: initialCommit,
      commitCount: 0,
      changedFiles: [],
    });
  });

  it('does not offer an update when the checkout is behind the build', async () => {
    const { repo, initialCommit } = createRepo();
    writeRepoFile(repo, 'app/source.txt', 'installed version\n');
    git(repo, 'add', 'app/source.txt');
    git(repo, 'commit', '-m', 'Build installed version');
    const builtCommit = git(repo, 'rev-parse', 'HEAD');

    git(repo, 'checkout', '--detach', initialCommit);

    const result = await checkForUpdate({ aiHome: repo, builtCommit, getPath });
    expect(result).toEqual({
      available: false, builtCommit, headCommit: initialCommit, commitCount: 0, changedFiles: [],
    });
  });

  it('offers an update when the built commit was amended away and later commits change the app', async () => {
    const { repo } = createRepo();
    writeRepoFile(repo, 'app/source.txt', 'installed version\n');
    git(repo, 'add', 'app/source.txt');
    git(repo, 'commit', '-m', 'Build installed version');
    const builtCommit = git(repo, 'rev-parse', 'HEAD');

    git(repo, 'commit', '--amend', '-m', 'Reworded build commit');
    const amendedCommit = git(repo, 'rev-parse', 'HEAD');
    expect(amendedCommit).not.toBe(builtCommit);
    expect(await checkForUpdate({ aiHome: repo, builtCommit, getPath })).toEqual({
      available: false, builtCommit, headCommit: amendedCommit, commitCount: 0, changedFiles: [],
    });

    writeRepoFile(repo, 'app/later.ts', 'export const later = 1;\n');
    git(repo, 'add', 'app/later.ts');
    git(repo, 'commit', '-m', 'Change app after amend');
    expect(await checkForUpdate({ aiHome: repo, builtCommit, getPath })).toEqual({
      available: true,
      history: 'diverged',
      builtCommit,
      headCommit: git(repo, 'rev-parse', 'HEAD'),
      commitCount: 2,
      changedFiles: ['app/later.ts'],
    });
  });

  it('detects forward updates under app, config, or claude-plugin', async () => {
    const { repo, initialCommit } = createRepo();
    writeRepoFile(repo, 'app/main.ts', 'export const a = 1;\n');
    git(repo, 'add', 'app/main.ts');
    git(repo, 'commit', '-m', 'Update app');

    const firstHead = git(repo, 'rev-parse', 'HEAD');
    const firstCheck = await checkForUpdate({ aiHome: repo, builtCommit: initialCommit, getPath });
    expect(firstCheck).toEqual({
      available: true,
      history: 'ahead',
      builtCommit: initialCommit,
      headCommit: firstHead,
      commitCount: 1,
      changedFiles: ['app/main.ts'],
    });

    writeRepoFile(repo, 'app/package-lock.json', '{"lockfileVersion":3,"updated":true}\n');
    writeRepoFile(repo, 'config/catalog.json', '{"schema":1}\n');
    git(repo, 'add', 'app/package-lock.json', 'config/catalog.json');
    git(repo, 'commit', '-m', 'Update lock and catalog');

    const secondHead = git(repo, 'rev-parse', 'HEAD');
    const secondCheck = await checkForUpdate({ aiHome: repo, builtCommit: initialCommit, getPath });
    expect(secondCheck).toEqual({
      available: true,
      history: 'ahead',
      builtCommit: initialCommit,
      headCommit: secondHead,
      commitCount: 2,
      changedFiles: ['app/main.ts', 'app/package-lock.json', 'config/catalog.json'],
    });

    writeRepoFile(repo, 'claude-plugin/hooks.json', '{}\n');
    git(repo, 'add', 'claude-plugin/hooks.json');
    git(repo, 'commit', '-m', 'Update plugin');
    const pluginCheck = await checkForUpdate({ aiHome: repo, builtCommit: secondHead, getPath });
    expect(pluginCheck.available).toBe(true);
    expect(pluginCheck.changedFiles).toEqual(['claude-plugin/hooks.json']);
  });
});

describe('createUpdateController', () => {
  const currentBuild: UpdateCheckResult = {
    available: false,
    builtCommit: 'c0',
    headCommit: 'c0',
    commitCount: 0,
    changedFiles: [],
  };

  function controllerForCheck(checkForUpdate: () => Promise<UpdateCheckResult>) {
    const showDialog = vi.fn<(options: UpdateDialogOptions) => Promise<number>>(async () => 0);
    const runUpdateBuild = vi.fn<(check: UpdateCheckResult) => Promise<BuildUpdateResult>>();
    const controller = createUpdateController({
      checkForUpdate,
      runUpdateBuild,
      showDialog,
      openPath: async () => undefined,
      setUpdating: () => undefined,
      getActiveSessionCount: () => 0,
      restartApp: async () => undefined,
    });
    return { controller, showDialog, runUpdateBuild };
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((complete) => { resolve = complete; });
    return { promise, resolve };
  }

  it('reports up-to-date and failed results only for manual checks', async () => {
    const check = vi.fn<() => Promise<UpdateCheckResult>>()
      .mockResolvedValueOnce(currentBuild)
      .mockResolvedValueOnce({ ...currentBuild, headCommit: null })
      .mockResolvedValueOnce(currentBuild)
      .mockResolvedValueOnce({ ...currentBuild, headCommit: null })
      .mockRejectedValueOnce(new Error('Git failed'));
    const { controller, showDialog, runUpdateBuild } = controllerForCheck(check);

    await controller.checkNow();
    await controller.checkNow();
    expect(showDialog).not.toHaveBeenCalled();

    await controller.checkNow({ interactive: true });
    await controller.checkNow({ interactive: true });
    await controller.checkNow({ interactive: true });
    expect(showDialog.mock.calls.map(([options]) => [options.type, options.message])).toEqual([
      ['info', 'ai-orchestrator is up to date.'],
      ['error', 'Could not check for updates'],
      ['error', 'Could not check for updates'],
    ]);
    expect(runUpdateBuild).not.toHaveBeenCalled();
  });

  it('shares a pending automatic check with manual requests and only shows one result', async () => {
    const pending = deferred<UpdateCheckResult>();
    const check = vi.fn(() => pending.promise);
    const { controller, showDialog } = controllerForCheck(check);

    const automatic = controller.checkNow();
    await Promise.resolve();
    expect(check).toHaveBeenCalledOnce();
    expect(controller.checkNow({ interactive: true })).toBe(automatic);
    expect(controller.checkNow({ interactive: true })).toBe(automatic);
    pending.resolve(currentBuild);
    await automatic;

    expect(check).toHaveBeenCalledOnce();
    expect(showDialog).toHaveBeenCalledOnce();
    expect(showDialog).toHaveBeenCalledWith(expect.objectContaining({ message: 'ai-orchestrator is up to date.' }));

    await controller.checkNow();
    expect(showDialog).toHaveBeenCalledOnce();
  });

  it('prompts automatically once per commit and lets users reopen the same prompt manually', async () => {
    let currentCheck: UpdateCheckResult = {
      available: true,
      history: 'ahead',
      builtCommit: 'c0',
      headCommit: 'c1',
      commitCount: 2,
      changedFiles: ['app/main.ts'],
    };
    const dialogs: UpdateDialogOptions[] = [];
    const runBuild = vi.fn<() => Promise<BuildUpdateResult>>();

    const controller = createUpdateController({
      checkForUpdate: async () => currentCheck,
      runUpdateBuild: runBuild,
      showDialog: async (opts) => {
        dialogs.push(opts);
        return 1;
      },
      openPath: async () => undefined,
      setUpdating: () => undefined,
      getActiveSessionCount: () => 0,
      restartApp: async () => undefined,
    });

    await controller.checkNow();
    await controller.checkNow();
    expect(dialogs).toHaveLength(1);
    expect(dialogs[0]?.message).toBe('A new version of ai-orchestrator is available (2 commits). Update now?');

    await controller.checkNow({ interactive: true });
    await controller.checkNow();
    expect(dialogs).toHaveLength(2);
    expect(dialogs[1]?.buttons).toEqual(['Update', 'Later']);

    currentCheck = { ...currentCheck, headCommit: 'c2', commitCount: 3 };
    await controller.checkNow();
    expect(dialogs).toHaveLength(3);
    expect(dialogs[2]?.message).toBe('A new version of ai-orchestrator is available (3 commits). Update now?');

    currentCheck = { ...currentCheck, headCommit: 'c1', commitCount: 2 };
    await controller.checkNow();
    expect(dialogs).toHaveLength(3);
    expect(runBuild).not.toHaveBeenCalled();
  });

  it.each([
    {
      history: 'diverged',
      commitCount: 2,
      message: 'A new version of ai-orchestrator is available (2 commits). Update now?',
      detail: 'Your source checkout has diverged from the commit this app was built from.',
    },
    {
      history: 'unknown',
      commitCount: 0,
      message: 'A new version of ai-orchestrator may be available. Update now?',
      detail: 'The commit this app was built from is not in your source checkout, so the app cannot tell what changed.',
    },
  ] as const)('explains the $history history in the update prompt', async ({ history, commitCount, message, detail }) => {
    const check = vi.fn(async (): Promise<UpdateCheckResult> => ({
      ...currentBuild, available: true, history, headCommit: 'c1', commitCount, changedFiles: [],
    }));
    const { controller, showDialog, runUpdateBuild } = controllerForCheck(check);
    showDialog.mockResolvedValueOnce(1);

    await controller.checkNow();
    expect(showDialog).toHaveBeenCalledOnce();
    expect(showDialog).toHaveBeenCalledWith(expect.objectContaining({ message, detail, buttons: ['Update', 'Later'] }));
    expect(runUpdateBuild).not.toHaveBeenCalled();
  });

  it('shares the update prompt, build, and restart prompt across concurrent requests', async () => {
    const updatePrompt = deferred<number>();
    const build = deferred<BuildUpdateResult>();
    const restartPrompt = deferred<number>();
    const check = vi.fn(async (): Promise<UpdateCheckResult> => ({
      ...currentBuild, available: true, history: 'ahead', headCommit: 'c1', commitCount: 1, changedFiles: ['app/main.ts'],
    }));
    const { controller, showDialog, runUpdateBuild } = controllerForCheck(check);
    showDialog.mockReturnValueOnce(updatePrompt.promise).mockReturnValueOnce(restartPrompt.promise);
    runUpdateBuild.mockReturnValueOnce(build.promise);

    const pending = controller.checkNow({ interactive: true });
    await vi.waitFor(() => expect(showDialog).toHaveBeenCalledOnce());
    expect(controller.checkNow()).toBe(pending);
    expect(controller.checkNow({ interactive: true })).toBe(pending);
    expect(runUpdateBuild).not.toHaveBeenCalled();

    updatePrompt.resolve(0);
    await vi.waitFor(() => expect(runUpdateBuild).toHaveBeenCalledOnce());
    expect(runUpdateBuild).toHaveBeenCalledWith(expect.objectContaining({ headCommit: 'c1' }));
    expect(controller.checkNow({ interactive: true })).toBe(pending);
    build.resolve({ ok: true, logPath: '', outputTail: '', appPath: null, error: null });

    await vi.waitFor(() => expect(showDialog).toHaveBeenCalledTimes(2));
    expect(controller.checkNow()).toBe(pending);
    expect(controller.checkNow({ interactive: true })).toBe(pending);
    restartPrompt.resolve(1);
    await pending;
    expect(check).toHaveBeenCalledOnce();
    expect(runUpdateBuild).toHaveBeenCalledOnce();
    expect(showDialog.mock.calls.map(([options]) => options.buttons)).toEqual([['Update', 'Later'], ['Restart', 'Later']]);
  });

  it('tracks updating state, confirms active sessions on restart, and restarts cleanly', async () => {
    const updatingStates: boolean[] = [];
    const dialogs: UpdateDialogOptions[] = [];
    const restartApp = vi.fn<(appPath: string | null) => Promise<void>>(async () => undefined);
    let activeSessions = 2;

    const controller = createUpdateController({
      checkForUpdate: async () => ({
        available: true,
        history: 'ahead',
        builtCommit: 'c0',
        headCommit: 'c1',
        commitCount: 1,
        changedFiles: ['app/main.ts'],
      }),
      runUpdateBuild: async () => ({
        ok: true,
        logPath: '/tmp/update-build.log',
        outputTail: 'ok',
        appPath: '/Users/test/Applications/ai-orchestrator.app',
        error: null,
      }),
      showDialog: async (opts) => {
        dialogs.push(opts);
        if (dialogs.length === 1) {
          return 0;
        }
        if (dialogs.length === 2) {
          return 0;
        }
        return 1;
      },
      openPath: async () => undefined,
      setUpdating: (val) => updatingStates.push(val),
      getActiveSessionCount: () => activeSessions,
      restartApp,
    });

    await controller.checkNow();
    expect(updatingStates).toEqual([true, false]);
    expect(dialogs.map((d) => d.message)).toEqual([
      'A new version of ai-orchestrator is available (1 commit). Update now?',
      'Update ready. Restart now?',
      'Sessions are running or waiting. Restart anyway?',
    ]);
    expect(dialogs[1]?.detail).toContain('2 sessions are currently running or waiting');
    expect(restartApp).not.toHaveBeenCalled();

    activeSessions = 0;
    const restartController = createUpdateController({
      checkForUpdate: async () => ({
        available: true,
        history: 'ahead',
        builtCommit: 'c0',
        headCommit: 'c2',
        commitCount: 1,
        changedFiles: ['app/main.ts'],
      }),
      runUpdateBuild: async () => ({
        ok: true,
        logPath: '/tmp/update-build.log',
        outputTail: 'ok',
        appPath: '/Users/test/Applications/ai-orchestrator.app',
        error: null,
      }),
      showDialog: async () => 0,
      openPath: async () => undefined,
      setUpdating: () => undefined,
      getActiveSessionCount: () => activeSessions,
      restartApp,
    });

    await restartController.checkNow();
    expect(restartApp).toHaveBeenCalledWith('/Users/test/Applications/ai-orchestrator.app');
  });

  it('shows last 20 lines and opens log when build fails', async () => {
    const dialogs: UpdateDialogOptions[] = [];
    const openPath = vi.fn<(p: string) => Promise<void>>(async () => undefined);
    const restartApp = vi.fn<(p: string | null) => Promise<void>>(async () => undefined);

    const controller = createUpdateController({
      checkForUpdate: async () => ({
        available: true,
        history: 'ahead',
        builtCommit: 'c0',
        headCommit: 'c1',
        commitCount: 1,
        changedFiles: ['app/main.ts'],
      }),
      runUpdateBuild: async () => ({
        ok: false,
        logPath: '/tmp/data/update-build.log',
        outputTail: 'line 2\nline 3\nerror!',
        appPath: null,
        error: 'npm failed',
      }),
      showDialog: async (opts) => {
        dialogs.push(opts);
        return dialogs.length === 1 ? 0 : 1;
      },
      openPath,
      setUpdating: () => undefined,
      getActiveSessionCount: () => 0,
      restartApp,
    });

    await controller.checkNow();
    expect(dialogs[1]?.message).toBe('Update failed');
    expect(dialogs[1]?.detail).toBe('line 2\nline 3\nerror!');
    expect(dialogs[1]?.buttons).toEqual(['OK', 'Open log']);
    expect(openPath).toHaveBeenCalledWith('/tmp/data/update-build.log');
    expect(restartApp).not.toHaveBeenCalled();
  });
});

describe('runUpdateBuild', () => {
  function makeBuildFixture() {
    const root = makeTempDir('updater-build-');
    const { repo, initialCommit } = createRepo();
    const dataDir = path.join(root, 'data');
    const homeDir = path.join(root, 'home');
    const tempBaseDir = path.join(root, 'tmp');
    const appPath = path.join(homeDir, 'Applications', 'ai-orchestrator.app');
    const appBinary = 'Contents/MacOS/ai-orchestrator';
    writeRepoFile(appPath, appBinary, 'installed');
    fs.mkdirSync(tempBaseDir);

    const installCalls = path.join(root, 'installer.log');
    writeExecutable(path.join(repo, 'app', 'scripts', 'install-app.sh'), `#!/bin/bash
set -euo pipefail
git rev-parse HEAD >> "${installCalls}"
cp "$1/${appBinary}" "$HOME/Applications/ai-orchestrator.app/${appBinary}"
`);
    writeRepoFile(repo, 'app/source.txt', 'approved source\n');
    git(repo, 'add', 'app');
    git(repo, 'commit', '-m', 'Approved update');
    const approvedCommit = git(repo, 'rev-parse', 'HEAD');

    const npmCalls = path.join(root, 'npm.log');
    const npmBin = path.join(root, 'bin', 'npm');
    writeExecutable(npmBin, `#!/bin/bash
set -euo pipefail
printf '%s|%s\n' "$(pwd -P)" "$*" >> "${npmCalls}"
[[ "$(git rev-parse HEAD)" == "$UPDATE_COMMIT" ]]
[[ "$(cat source.txt)" == 'approved source' ]]
[[ ! -e untracked.txt && ! -e node_modules/live-only ]]
if git symbolic-ref --quiet HEAD; then exit 1; fi
if [[ "$*" == 'ci --include=dev' ]]; then
  mkdir -p node_modules
  touch node_modules/fixture-ci
  exit 0
fi
[[ -f node_modules/fixture-ci && "$1 $2 $3" == 'run package --' ]]
out="\${4#-c.directories.output=}"
bundle="$out/mac-arm64/ai-orchestrator.app"
mkdir -p "$bundle/Contents/MacOS" "$bundle/Contents/Resources/app/dist"
printf '%s' "$UPDATE_COMMIT" > "$bundle/${appBinary}"
printf '{"commit":"%s","builtAt":"test"}\n' "$UPDATE_COMMIT" > "$bundle/Contents/Resources/app/dist/build-info.json"
if [[ -n "\${ARCHIVE_COMMIT:-}" ]]; then
  mkdir -p "$bundle/Contents/Resources/app.asar/dist"
  printf '{"commit":"%s","builtAt":"test"}\n' "$ARCHIVE_COMMIT" > "$bundle/Contents/Resources/app.asar/dist/build-info.json"
fi
`);
    const options = {
      aiHome: repo,
      approvedCommit,
      dataDir,
      getPath: async () => process.env.PATH ?? '',
      baseEnv: { ...process.env, HOME: homeDir, NODE_ENV: 'production', UPDATE_COMMIT: approvedCommit },
      npmBin,
      tempBaseDir,
    };
    return { repo, initialCommit, approvedCommit, appPath, appBinary, installCalls, npmCalls, options };
  }

  it.each(['packed', 'unpacked'])('builds the approved commit after the live checkout moves and installs the %s bundle', async (layout) => {
    const { repo, initialCommit, approvedCommit, appPath, appBinary, installCalls, npmCalls, options } = makeBuildFixture();
    const check = await checkForUpdate({ aiHome: repo, builtCommit: initialCommit, getPath: options.getPath });
    expect(check).toMatchObject({ available: true, headCommit: approvedCommit });
    if (!check.available) throw new Error('Fixture did not offer an update');

    writeRepoFile(repo, 'app/source.txt', 'newer live commit\n');
    git(repo, 'add', 'app/source.txt');
    git(repo, 'commit', '-m', 'Advance checkout after check');
    const liveHead = git(repo, 'rev-parse', 'HEAD');
    writeRepoFile(repo, 'app/source.txt', 'dirty working copy\n');
    writeRepoFile(repo, 'app/untracked.txt', 'live untracked source\n');
    writeRepoFile(repo, 'app/node_modules/live-only', 'live dependency\n');
    writeExecutable(path.join(repo, 'app', 'scripts', 'install-app.sh'), '#!/bin/bash\nexit 42\n');
    const statusBefore = git(repo, 'status', '--porcelain');
    const gitDir = path.join(repo, '.git');

    const result = await runUpdateBuild({
      ...options,
      approvedCommit: check.headCommit,
      baseEnv: {
        ...options.baseEnv,
        GIT_DIR: gitDir,
        GIT_WORK_TREE: repo,
        GIT_COMMON_DIR: gitDir,
        GIT_INDEX_FILE: path.join(gitDir, 'index'),
        ARCHIVE_COMMIT: layout === 'packed' ? approvedCommit : '',
      },
    });

    expect(result).toMatchObject({ ok: true, appPath, error: null });
    expect(fs.readFileSync(path.join(appPath, appBinary), 'utf8')).toBe(approvedCommit);
    expect(fs.readFileSync(installCalls, 'utf8').trim()).toBe(approvedCommit);
    const [ci, packaging, ...otherCalls] = fs.readFileSync(npmCalls, 'utf8').trim().split('\n');
    expect(ci).toMatch(/\/source\/app\|ci --include=dev$/);
    expect(ci).toContain(fs.realpathSync(options.tempBaseDir));
    expect(packaging).toMatch(/\/source\/app\|run package -- -c\.directories\.output=/);
    expect(otherCalls).toEqual([]);
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(liveHead);
    expect(git(repo, 'status', '--porcelain')).toBe(statusBefore);
    expect(fs.readFileSync(path.join(repo, 'app', 'source.txt'), 'utf8')).toBe('dirty working copy\n');
    expect(fs.readFileSync(path.join(repo, 'app', 'node_modules', 'live-only'), 'utf8')).toBe('live dependency\n');
    expect(fs.readdirSync(options.tempBaseDir)).toEqual([]);
  });

  it('rejects a mismatching archive even when an unpacked copy claims the approved commit', async () => {
    const { initialCommit, approvedCommit, appPath, appBinary, installCalls, options } = makeBuildFixture();
    const result = await runUpdateBuild({
      ...options,
      baseEnv: { ...options.baseEnv, ARCHIVE_COMMIT: initialCommit },
    });

    expect(result).toMatchObject({ ok: false, appPath: null });
    expect(result.error).toContain(`does not match ${approvedCommit}`);
    expect(result.error).toContain(`found ${initialCommit}`);
    expect(fs.existsSync(installCalls)).toBe(false);
    expect(fs.readFileSync(path.join(appPath, appBinary), 'utf8')).toBe('installed');
    expect(fs.readdirSync(options.tempBaseDir)).toEqual([]);
  });

  it('stops before running npm when the approved commit is unavailable', async () => {
    const { appPath, appBinary, npmCalls, installCalls, options } = makeBuildFixture();
    const result = await runUpdateBuild({ ...options, approvedCommit: '0'.repeat(40) });

    expect(result).toMatchObject({ ok: false, appPath: null });
    expect(result.outputTail).toContain('checkout --detach');
    expect(fs.existsSync(npmCalls)).toBe(false);
    expect(fs.existsSync(installCalls)).toBe(false);
    expect(fs.readFileSync(path.join(appPath, appBinary), 'utf8')).toBe('installed');
    expect(fs.readdirSync(options.tempBaseDir)).toEqual([]);
  });

  it('returns the last 20 lines and writes the full build log when npm fails', async () => {
    const { appPath, appBinary, installCalls, options } = makeBuildFixture();
    writeExecutable(options.npmBin, `#!/bin/bash
for i in $(seq 1 25); do
  echo "build-line-$i" >&2
done
exit 1
`);

    const result = await runUpdateBuild(options);

    expect(result).toMatchObject({ ok: false, appPath: null });
    const tail = result.outputTail.split('\n');
    expect(tail).toHaveLength(20);
    expect(tail[0]).toBe('build-line-6');
    expect(tail[19]).toBe('build-line-25');
    const logContents = fs.readFileSync(result.logPath, 'utf8');
    expect(logContents).toContain('build-line-1');
    expect(logContents).toContain('build-line-25');
    expect(fs.existsSync(installCalls)).toBe(false);
    expect(fs.readFileSync(path.join(appPath, appBinary), 'utf8')).toBe('installed');
    expect(fs.readdirSync(options.tempBaseDir)).toEqual([]);
  });
});
