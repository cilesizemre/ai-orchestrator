import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const SERVER_LOCK_FILE = 'server.lock';

export class ServerLockError extends Error {
  constructor(
    readonly lockPath: string,
    readonly holderPid: number,
  ) {
    super(
      `Another ai-orchestrator (pid ${holderPid}) is already using the data folder ${path.dirname(lockPath)}. ` +
        'Quit it first, or set AI_ORCHESTRATOR_DATA_DIR to another folder. ' +
        `If no ai-orchestrator is running, delete ${lockPath}.`,
    );
    this.name = 'ServerLockError';
  }
}

export interface ServerLock {
  release(): Promise<void>;
}

interface LockContent {
  pid: number;
  token: string;
}

const TAKEOVER_ATTEMPTS = 3;
const TAKEOVER_SUFFIX = '.takeover';

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function readLock(lockPath: string): Promise<LockContent | null> {
  try {
    const parsed = JSON.parse(await fs.readFile(lockPath, 'utf8')) as Partial<LockContent>;
    if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0 && typeof parsed.token === 'string') {
      return { pid: parsed.pid, token: parsed.token };
    }
    return null;
  } catch {
    return null;
  }
}

async function placeLock(lockPath: string, content: LockContent): Promise<boolean> {
  const tmpPath = `${lockPath}.tmp-${content.token}`;
  await fs.writeFile(tmpPath, `${JSON.stringify(content)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    await fs.link(tmpPath, lockPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      return false;
    }
    throw err;
  } finally {
    await fs.rm(tmpPath, { force: true });
  }
}

async function releaseLock(lockPath: string, token: string): Promise<void> {
  const current = await readLock(lockPath);
  if (current?.token === token) {
    await fs.rm(lockPath, { force: true });
  }
}

async function readHolderUnlessAlive(lockPath: string, filePath: string): Promise<LockContent | null> {
  const holder = await readLock(filePath);
  if (holder && isProcessAlive(holder.pid)) {
    throw new ServerLockError(lockPath, holder.pid);
  }
  return holder;
}

async function clearDeadTakeover(lockPath: string, takeoverPath: string): Promise<void> {
  if (await readHolderUnlessAlive(lockPath, takeoverPath)) {
    await fs.rm(takeoverPath, { force: true });
  }
}

async function takeOverStaleLock(lockPath: string, content: LockContent): Promise<boolean> {
  const takeoverPath = `${lockPath}${TAKEOVER_SUFFIX}`;
  if (!(await placeLock(takeoverPath, content))) {
    await clearDeadTakeover(lockPath, takeoverPath);
    return false;
  }
  try {
    await readHolderUnlessAlive(lockPath, lockPath);
    await fs.rm(lockPath, { force: true });
    return await placeLock(lockPath, content);
  } finally {
    await releaseLock(takeoverPath, content.token);
  }
}

export async function acquireServerLock(dataDir: string): Promise<ServerLock> {
  const lockPath = path.join(dataDir, SERVER_LOCK_FILE);
  const content: LockContent = { pid: process.pid, token: crypto.randomUUID() };
  for (let attempt = 0; attempt < TAKEOVER_ATTEMPTS; attempt += 1) {
    if ((await placeLock(lockPath, content)) || (await takeOverStaleLock(lockPath, content))) {
      return { release: () => releaseLock(lockPath, content.token) };
    }
  }
  throw new Error(`Could not take the server lock at ${lockPath}`);
}
