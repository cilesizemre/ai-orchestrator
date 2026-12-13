import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionStore } from '../../server/sessions/sessionStore.js';
import { createSettingsStore } from '../../server/settings/settingsStore.js';
import type { SessionMeta } from '../../shared/types.js';

function traceSyncAndRename(): string[] {
  const calls: string[] = [];
  const realOpen = fs.open.bind(fs);
  vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
    const handle = await realOpen(...args);
    const realSync = handle.sync.bind(handle);
    handle.sync = async () => {
      calls.push(`sync ${path.basename(String(args[0]))}`);
      await realSync();
    };
    return handle;
  });
  const realRename = fs.rename.bind(fs);
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    calls.push(`rename ${path.basename(String(from))}`);
    await realRename(from, to);
  });
  return calls;
}

function syncedBeforeRename(calls: string[], tmpPrefix: string): boolean {
  const renameIndex = calls.findIndex((call) => call.startsWith(`rename ${tmpPrefix}`));
  if (renameIndex === -1) {
    return false;
  }
  const tmpName = calls[renameIndex]!.slice('rename '.length);
  return calls.slice(0, renameIndex).includes(`sync ${tmpName}`);
}

describe('durable JSON writes', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-durable-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  it('syncs the settings temp file before renaming it over settings.json', async () => {
    const store = createSettingsStore(dataDir);
    await store.read();
    const calls = traceSyncAndRename();
    await store.update({ theme: 'light' });
    expect(syncedBeforeRename(calls, '.settings.json.tmp-')).toBe(true);
    expect(JSON.parse(await fs.readFile(path.join(dataDir, 'settings.json'), 'utf8')).theme).toBe('light');
  });

  it('syncs the session temp file before renaming it over session.json', async () => {
    const store = await SessionStore.open(dataDir);
    const meta: SessionMeta = {
      id: 'sess-1',
      title: 'Session',
      repo: '/tmp/repo',
      checkout: { kind: 'current', path: '/tmp/repo', branch: 'main' },
      team: {
        coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto' },
        implementers: [],
      },
      mode: 'auto',
      acpSessionId: null,
      status: 'idle',
      createdAt: '2026-11-29T00:00:00.000Z',
      updatedAt: '2026-11-29T00:00:00.000Z',
      doneAt: null,
    };
    const calls = traceSyncAndRename();
    await store.put(meta);
    expect(syncedBeforeRename(calls, '.session.json.tmp-')).toBe(true);
    expect(await store.get('sess-1')).toEqual(meta);
  });
});
