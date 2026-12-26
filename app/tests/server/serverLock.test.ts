import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startServer, type RunningServer } from '../../server/index.js';
import { acquireServerLock, SERVER_LOCK_FILE, ServerLockError, type ServerLock } from '../../server/serverLock.js';

describe('server data folder lock', () => {
  const dirs: string[] = [];
  const servers: RunningServer[] = [];

  async function makeDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  async function start(dataDir: string): Promise<RunningServer> {
    const scratch = await makeDir('ai-orch-lock-scratch-');
    const server = await startServer({
      dataDir,
      aiHome: scratch,
      stateRoot: path.join(scratch, 'state'),
      rootsFile: path.join(scratch, 'roots'),
      claudeProjectsRoot: path.join(scratch, 'projects'),

      getPath: async () => '/usr/bin:/bin',
      baseEnv: { PATH: '/usr/bin:/bin', HOME: scratch },
    });
    servers.push(server);
    return server;
  }

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()?.close();
    }
    while (dirs.length > 0) {
      await fs.rm(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('refuses a second live server on the same data folder with a clear message', async () => {
    const dataDir = await makeDir('ai-orch-lock-data-');
    const first = await start(dataDir);
    const lockPath = path.join(dataDir, SERVER_LOCK_FILE);

    const second = start(dataDir);
    await expect(second).rejects.toBeInstanceOf(ServerLockError);
    await expect(second).rejects.toThrow(
      `Another ai-orchestrator (pid ${process.pid}) is already using the data folder ${dataDir}.`,
    );
    expect(JSON.parse(await fs.readFile(lockPath, 'utf8')).pid).toBe(process.pid);

    await first.close();
    servers.length = 0;
    await expect(fs.access(lockPath)).rejects.toThrow();
    const third = await start(dataDir);
    expect(third.port).toBeGreaterThan(0);
  });

  it('takes over a stale lock left by a process that is gone', async () => {
    const dataDir = await makeDir('ai-orch-lock-stale-');
    const gone = spawnSync('/usr/bin/true');
    expect(gone.pid).toBeGreaterThan(0);
    const lockPath = path.join(dataDir, SERVER_LOCK_FILE);
    await fs.writeFile(lockPath, JSON.stringify({ pid: gone.pid, token: 'old' }), 'utf8');

    await start(dataDir);
    const lock = JSON.parse(await fs.readFile(lockPath, 'utf8'));
    expect(lock.pid).toBe(process.pid);
    expect(lock.token).not.toBe('old');
  });

  it('lets only one of several concurrent starts take over a stale lock', async () => {
    const dataDir = await makeDir('ai-orch-lock-race-');
    const gone = spawnSync('/usr/bin/true');
    expect(gone.pid).toBeGreaterThan(0);
    const lockPath = path.join(dataDir, SERVER_LOCK_FILE);
    await fs.writeFile(lockPath, JSON.stringify({ pid: gone.pid, token: 'old' }), 'utf8');
    const realRm = fs.rm.bind(fs);
    let lockRemovals = 0;
    const rmSpy = vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (target === lockPath) {
        lockRemovals += 1;
        await new Promise((resolve) => setTimeout(resolve, lockRemovals * 20));
      }
      return realRm(target, options);
    });

    try {
      const results = await Promise.allSettled([1, 2, 3, 4].map(() => acquireServerLock(dataDir)));
      const winners = results.filter((result): result is PromiseFulfilledResult<ServerLock> => result.status === 'fulfilled');
      const losers = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');

      expect(winners).toHaveLength(1);
      for (const loser of losers) {
        expect(loser.reason).toBeInstanceOf(ServerLockError);
      }
      await winners[0]!.value.release();
    } finally {
      rmSpy.mockRestore();
    }
    expect(await fs.readdir(dataDir)).toEqual([]);
  });
});
