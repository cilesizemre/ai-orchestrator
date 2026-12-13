import fs from 'node:fs/promises';
import path from 'node:path';

// Inputs opened by `impl logs --round`, including its follow path.
const ROUND_LOG_FILES = [
  'summary.json', 'backend', 'model', 'effort', 'provider-status', 'disposition',
  'resolved', 'outcome', 'foreign', 'stderr.log',
] as const;

async function isOptionalRegularFile(file: string): Promise<boolean> {
  try {
    return (await fs.lstat(file)).isFile();
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

export async function isReadableLogRound(stateRoot: string, stageId: string, round: number): Promise<boolean> {
  const stageDir = path.join(stateRoot, stageId);
  const roundDir = path.join(stageDir, `round-${round}`);
  try {
    if (!(await fs.lstat(stageDir)).isDirectory() || !(await fs.lstat(roundDir)).isDirectory()) return false;
    if (!(await fs.lstat(path.join(stageDir, 'repo'))).isFile()) return false;
    const regularFiles = await Promise.all(ROUND_LOG_FILES.map((name) => isOptionalRegularFile(path.join(roundDir, name))));
    return regularFiles.every(Boolean);
  } catch {
    return false;
  }
}
