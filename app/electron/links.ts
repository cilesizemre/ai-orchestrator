import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface OpenLinkResult {
  ok: boolean;
  error?: string;
  revealed?: boolean;
}

export interface LocalPathTarget {
  realPath: string;
  isFile: boolean;
}

export interface OpenLinkDeps {
  openExternal: (url: string) => Promise<void>;
  openPath: (filePath: string) => Promise<string>;
  revealPath: (filePath: string) => void;
  inspectPath?: (filePath: string) => Promise<LocalPathTarget | null>;
}

export const OPENABLE_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.md', '.markdown', '.txt', '.log', '.json', '.csv', '.tsv', '.yaml', '.yml', '.toml',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.heic', '.pdf',
]);

export async function inspectLocalPath(filePath: string): Promise<LocalPathTarget | null> {
  try {
    const realPath = await fs.realpath(filePath);
    const stat = await fs.stat(realPath);
    return { realPath, isFile: stat.isFile() };
  } catch {
    return null;
  }
}

export function localFileAction(target: LocalPathTarget): 'open' | 'reveal' {
  return target.isFile && OPENABLE_FILE_EXTENSIONS.has(path.extname(target.realPath).toLowerCase()) ? 'open' : 'reveal';
}

export function isExternalUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:';
  } catch {
    return false;
  }
}

export function resolveFileUrlPath(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'file:') {
      return null;
    }
    if (parsed.hostname !== '' && parsed.hostname.toLowerCase() !== 'localhost') {
      return null;
    }
    parsed.hash = '';
    parsed.search = '';
    return fileURLToPath(parsed);
  } catch {
    return null;
  }
}

export async function openSafeLink(rawUrl: string, deps: OpenLinkDeps): Promise<OpenLinkResult> {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: 'Invalid link' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Invalid link' };
  }

  if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:') {
    try {
      await deps.openExternal(trimmed);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Failed to open external link' };
    }
  }

  if (parsed.protocol === 'file:') {
    const filePath = resolveFileUrlPath(trimmed);
    if (!filePath) {
      return { ok: false, error: 'Invalid local file link' };
    }

    const target = await (deps.inspectPath ?? inspectLocalPath)(filePath);
    if (!target) {
      return { ok: false, error: `File not found: ${filePath}` };
    }

    try {
      if (localFileAction(target) === 'reveal') {
        deps.revealPath(target.realPath);
        return { ok: true, revealed: true };
      }
      const openError = await deps.openPath(target.realPath);
      if (openError) {
        return { ok: false, error: openError };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Failed to open file' };
    }
  }

  return { ok: false, error: `Blocked unsupported link protocol: ${parsed.protocol}` };
}

export function handleWindowOpenUrl(url: string, deps: Pick<OpenLinkDeps, 'openExternal'>): { action: 'deny' } {
  if (isExternalUrl(url)) {
    void deps.openExternal(url.trim()).catch(() => undefined);
  }
  return { action: 'deny' };
}
