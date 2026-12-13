import os from 'node:os';
import path from 'node:path';
import { startServer, type RunningServer } from './index.js';
import { ServerLockError } from './serverLock.js';

function defaultDataDir(): string {
  return process.env.AI_ORCHESTRATOR_DATA_DIR || path.join(os.homedir(), 'Library', 'Application Support', 'ai-orchestrator');
}

function parsePort(raw: string | undefined): number {
  if (!raw) {
    return 0;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw new Error(`Invalid AI_ORCHESTRATOR_PORT: ${raw}`);
  }
  return value;
}

async function startOrExit(): Promise<RunningServer> {
  try {
    return await startServer({
      port: parsePort(process.env.AI_ORCHESTRATOR_PORT),
      dataDir: defaultDataDir(),
      staticDir: path.resolve(import.meta.dirname, '..', 'web'),
    });
  } catch (err) {
    if (err instanceof ServerLockError) {
      process.stderr.write(`ai-orchestrator: ${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
}

const running = await startOrExit();

process.stdout.write(`ai-orchestrator: ${running.url}\n`);
process.stderr.write(`ai-orchestrator: home=${running.aiHome ?? '(none)'}\n`);

let shuttingDown = false;
const shutdown = (): void => {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  void running.close().finally(() => {
    process.exit(0);
  });
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
