import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export function defaultRootsFile(homeDir: string = os.homedir()): string {
  return path.join(homeDir, '.config', 'deepseek-impl', 'roots');
}

export function parseRootLine(rawLine: string, homeDir: string): string | null {
  const withoutCr = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  let line = withoutCr.trim();
  if (!line || line.startsWith('#')) {
    return null;
  }
  if (line === '~' || line.startsWith('~/')) {
    line = `${homeDir}${line.slice(1)}`;
  }
  while (line.length > 1 && line.endsWith('/')) {
    line = line.slice(0, -1);
  }
  if (!line.startsWith('/') || line === '/') {
    return null;
  }
  return line;
}

export async function readRoots(rootsFile?: string, homeDir: string = os.homedir()): Promise<string[]> {
  const targetFile = rootsFile ?? defaultRootsFile(homeDir);
  let content: string;
  try {
    const file = await fs.open(targetFile, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) return [];
      content = await file.readFile('utf8');
    } finally {
      await file.close();
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw err;
  }

  return resolveRootLines(content, homeDir);
}

async function resolveRootLines(content: string, homeDir: string): Promise<string[]> {
  const resolved: string[] = [];
  const seen = new Set<string>();

  for (const rawLine of content.split('\n')) {
    const candidate = parseRootLine(rawLine, homeDir);
    if (!candidate) {
      continue;
    }
    try {
      const stat = await fs.stat(candidate);
      if (!stat.isDirectory()) {
        continue;
      }
      const real = await fs.realpath(candidate);
      if (!seen.has(real)) {
        seen.add(real);
        resolved.push(real);
      }
    } catch {
      continue;
    }
  }

  return resolved;
}

export class InvalidRootFolderError extends Error {}

function isRepresentableRoot(folder: string, homeDir: string): boolean {
  return !/[\u0000-\u001f\u007f\u0085\u2028\u2029]/.test(folder) && parseRootLine(folder, homeDir) === folder;
}

export interface RootsManager {
  addRoot: (folder: string) => Promise<string>;
  removeRoot: (folder: string) => Promise<void>;
}

export function createRootsManager(rootsFile: string, homeDir: string): RootsManager {
  let pending = Promise.resolve();
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const update = pending.then(task);
    pending = update.then(() => {}, () => {});
    return update;
  };

  const addRoot = (folder: string) => enqueue(async () => {
    let realFolder: string;
    try {
      if (!path.isAbsolute(folder)) throw new Error();
      realFolder = await fs.realpath(folder);
      if (!(await fs.stat(realFolder)).isDirectory()) throw new Error();
    } catch {
      throw new InvalidRootFolderError('Choose an existing folder.');
    }
    if (!isRepresentableRoot(realFolder, homeDir)) {
      throw new InvalidRootFolderError('This folder cannot be added to the workspace roots file. Choose a different folder.');
    }

    await fs.mkdir(path.dirname(rootsFile), { recursive: true, mode: 0o700 });
    const { O_CREAT, O_APPEND, O_RDWR, O_NONBLOCK } = fs.constants;
    const file = await fs.open(rootsFile, O_CREAT | O_APPEND | O_RDWR | O_NONBLOCK, 0o600);
    try {
      if (!(await file.stat()).isFile()) throw new Error('The roots path is not a regular file.');
      const content = await file.readFile('utf8');
      if (!(await resolveRootLines(content, homeDir)).includes(realFolder)) {
        const firstNewline = content.indexOf('\n');
        const newline = firstNewline > 0 && content[firstNewline - 1] === '\r' ? '\r\n' : '\n';
        let nextLine = realFolder + newline;
        if (content && !content.endsWith('\n')) {
          const separator = content.endsWith('\r') ? '\n' : newline;
          nextLine = separator + nextLine;
        }
        await file.appendFile(nextLine, 'utf8');
        await file.sync();
      }
    } finally {
      await file.close();
    }
    return realFolder;
  });

  const removeRoot = (folder: string) => enqueue(async () => {
    if (typeof folder !== 'string' || folder.length === 0 || !path.isAbsolute(folder)) {
      throw new InvalidRootFolderError('Choose a valid folder path.');
    }
    let target: string;
    try {
      target = await fs.realpath(folder);
    } catch {
      const parsedTarget = parseRootLine(folder, homeDir);
      if (parsedTarget === null) {
        throw new InvalidRootFolderError('Choose a valid folder path.');
      }
      target = parsedTarget;
    }

    let content: string;
    let mode: number;
    let targetFile: string;
    try {
      const file = await fs.open(rootsFile, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        if (!stat.isFile()) {
          return;
        }
        mode = (stat.mode & 0o777) || 0o600;
        content = await file.readFile('utf8');
      } finally {
        await file.close();
      }
      targetFile = await fs.realpath(rootsFile);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      throw err;
    }

    const kept: string[] = [];
    let removed = false;
    for (const segment of content.split(/(?<=\n)/)) {
      if (!segment) {
        continue;
      }
      const parsed = parseRootLine(segment, homeDir);
      if (parsed === null) {
        kept.push(segment);
        continue;
      }
      let real = parsed;
      try {
        real = await fs.realpath(parsed);
      } catch {
        real = parsed;
      }
      if (real === target || parsed === target) {
        removed = true;
        continue;
      }
      kept.push(segment);
    }

    if (!removed) {
      return;
    }

    const firstNewline = content.indexOf('\n');
    const newline = firstNewline > 0 && content[firstNewline - 1] === '\r' ? '\r\n' : '\n';
    let next = kept.join('');
    if (next && !next.endsWith('\n')) {
      next += next.endsWith('\r') ? '\n' : newline;
    }

    const tempFile = path.join(path.dirname(targetFile), `.roots-${process.pid}-${crypto.randomUUID()}.tmp`);
    try {
      const temp = await fs.open(tempFile, 'wx', mode);
      try {
        await temp.writeFile(next, 'utf8');
        await temp.sync();
      } finally {
        await temp.close();
      }
      await fs.chmod(tempFile, mode);
      await fs.rename(tempFile, targetFile);
    } catch (err) {
      await fs.rm(tempFile, { force: true }).catch(() => {});
      throw err;
    }
  });

  return { addRoot, removeRoot };
}

export function createRootsWriter(rootsFile: string, homeDir: string): (folder: string) => Promise<string> {
  return createRootsManager(rootsFile, homeDir).addRoot;
}
