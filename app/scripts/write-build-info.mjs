import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const outPath = path.resolve(import.meta.dirname, '..', 'dist', 'build-info.json');

const commit = execFileSync(
  'git',
  ['-C', repoRoot, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', 'rev-parse', 'HEAD'],
  { encoding: 'utf8', shell: false },
).trim();

if (!commit) {
  throw new Error('Failed to resolve git HEAD commit');
}

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(
  outPath,
  JSON.stringify({ commit, builtAt: new Date().toISOString() }, null, 2) + '\n',
  'utf8',
);
