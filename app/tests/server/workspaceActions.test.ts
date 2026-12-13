import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SessionMeta, StageView } from '../../shared/types.js';
import { workspaceSelection, type WorkspaceResult } from '../../shared/workspace.js';
import { startServer, type RunningServer } from '../../server/index.js';
import { EventLog } from '../../server/sessions/eventLog.js';
import { SessionStore } from '../../server/sessions/sessionStore.js';

const STAGE = 'stage-kept';
const FIXTURE = path.resolve(import.meta.dirname, '../fixtures/stages/kept');
const TOOL_PATH = '/usr/bin:/bin';

describe('session workspace actions', () => {
  let root: string;
  let stateRoot: string;
  let stageDir: string;
  let checkout: string;
  let server: RunningServer;
  let guard: ReturnType<typeof workspaceSelection>;

  const url = (session: string, stage = STAGE) =>
    `http://127.0.0.1:${server.port}/api/sessions/${session}/stages/${stage}/workspace`;
  const authorization = () => ({ Authorization: `Bearer ${server.token}` });
  const post = (session: string, action: string, options: Record<string, unknown> = {},
    headers: Record<string, string> = authorization(), stage = STAGE) => fetch(url(session, stage), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ ...guard, action, confirmed: true, ...options }),
  });
  const calls = () => fs.readFile(path.join(root, 'calls'), 'utf8').catch(() => '');

  async function status(overrides: Record<string, unknown> = {}) {
    await fs.writeFile(path.join(root, 'status'), JSON.stringify({
      schema: 1,
      stages: [{
        stage_id: STAGE, running: false, workspace_kept: true, unfinished_publish: false,
        last_round: { round: 1 }, ...overrides,
      }],
    }));
  }

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'desktop-workspace-actions-')));
    const aiHome = path.join(root, 'cli install');
    const dataDir = path.join(root, 'data');
    stateRoot = path.join(root, 'stage state');
    stageDir = path.join(stateRoot, STAGE);
    checkout = path.join(root, 'repo with spaces');
    await Promise.all([
      fs.mkdir(path.join(aiHome, 'bin'), { recursive: true }),
      fs.mkdir(path.join(stageDir, 'round-1'), { recursive: true }),
      fs.mkdir(checkout),
    ]);
    for (const file of ['round-1/summary.json', 'round-1/changes.patch', 'round-1/prompt.md', 'summary.json']) {
      await fs.copyFile(path.join(FIXTURE, file), path.join(stageDir, file));
    }
    await fs.writeFile(path.join(stageDir, 'repo'), checkout + '\n');
    await fs.writeFile(path.join(stageDir, 'changes.patch'), 'STALE CUMULATIVE PATCH');
    await status();

    const stub = [
      '#!/bin/sh',
      'printf "%s\\n" "$@" "$AI_ORCHESTRATOR_STATE_ROOT" "$PATH" >> "$TEST_ROOT/calls"',
      'if [ "$1" = status ]; then',
      '  if [ -f "$TEST_ROOT/start-round" ]; then mkdir "$AI_ORCHESTRATOR_STATE_ROOT/$2/round-2"; fi',
      '  cat "$TEST_ROOT/status"',
      '  exit 0',
      'fi',
      'if [ "$3" = show ]; then',
      '  printf "round: 1\\nconflicts:\\n  README\\nchanges:\\n  src/client.ts (new)\\n"',
      '  exit 0',
      'fi',
      'printf "The repo changed at README\\n"',
      'printf "See the private checkout\\n" >&2',
      'exit 9',
    ].join('\n');
    await fs.writeFile(path.join(aiHome, 'bin', 'impl'), stub, { mode: 0o700 });
    const store = await SessionStore.open(dataDir);
    const now = new Date().toISOString();
    const base: SessionMeta = {
      id: 'owner', title: 'Kept recovery', repo: checkout,
      checkout: { kind: 'current', path: checkout, branch: 'main' }, acpSessionId: null,
      team: { coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto' }, implementers: [] },
      mode: 'auto', status: 'disconnected', doneAt: now, createdAt: now, updatedAt: now,
    };
    await store.put(base);
    await store.put({ ...base, id: 'another-session' });
    await store.put({ ...base, id: 'wrong-checkout', checkout: { ...base.checkout, path: root } });
    for (const id of ['owner', 'another-session', 'wrong-checkout']) {
      new EventLog(store.eventLogPath(id)).append({
        dir: 'app', kind: 'stage.linked', payload: { stageId: STAGE, toolCallId: 'tool' },
      });
    }
    new EventLog(path.join(dataDir, 'stage-owners.jsonl')).append({
      dir: 'app', kind: 'stage.linked', payload: { stageId: 'other-stage', toolCallId: null, sessionId: 'wrong-checkout' },
    });
    await fs.cp(stageDir, path.join(stateRoot, 'other-stage'), { recursive: true });
    server = await startServer({
      aiHome, dataDir, stateRoot, quotaImplBin: '/usr/bin/true', getPath: async () => TOOL_PATH,
      baseEnv: () => ({ HOME: root, TEST_ROOT: root, AI_ORCHESTRATOR_STATE_ROOT: '/ignored' }),
    });
    const response = await fetch(`http://127.0.0.1:${server.port}/api/stages/${STAGE}?sessionId=owner`, { headers: authorization() });
    expect(response.status).toBe(200);
    guard = workspaceSelection(await response.json() as StageView);
    expect(guard?.round).toBe(1);
  });

  afterEach(async () => {
    await server?.close();
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  it('authenticates and binds both the stage owner and exact checkout', async () => {
    expect((await post('owner', 'show', {}, {})).status).toBe(401);
    expect((await post('owner', 'show', {}, { ...authorization(), Origin: 'https://elsewhere.example' })).status).toBe(403);
    expect((await post('another-session', 'show')).status).toBe(404);
    expect((await post('wrong-checkout', 'publish', {}, authorization(), 'other-stage')).status).toBe(404);
    expect((await post('owner', 'publish', { confirmed: false })).status).toBe(400);
    expect((await post('owner', 'publish', {}, authorization(), '%2e%2e%2fescape')).status).toBe(400);
    expect(await calls()).toBe('');
  });

  it('shows CLI paths and conflicts with the held round patch and its evidence marker', async () => {
    await fs.writeFile(path.join(stageDir, 'round-1', 'evidence-incomplete'), 'Partial evidence');
    const res = await post('owner', 'show');
    expect(res.status).toBe(200);
    expect(await res.json() as WorkspaceResult).toMatchObject({
      stage: { status: 'kept', workspaceKept: true },
      command: { code: 0, stdout: expect.stringContaining('conflicts:\n  README\nchanges:\n  src/client.ts') },
      patch: {
        raw: await fs.readFile(path.join(stageDir, 'round-1', 'changes.patch'), 'utf8'), incomplete: true,
      },
    });
    expect(await calls()).toBe(['workspace', STAGE, 'show', '--repo', checkout, stateRoot, TOOL_PATH, ''].join('\n'));

    await fs.rm(path.join(stageDir, 'round-1', 'changes.patch'));
    const withoutPatch = await post('owner', 'show');
    expect(await withoutPatch.json()).toMatchObject({ patch: null });
  });

  it('checks the exact confirmed round and refuses a running or unrecovered workspace', async () => {
    expect((await post('owner', 'discard', { round: 2 })).status).toBe(409);
    expect((await post('owner', 'publish', { guard: 'different stage state' })).status).toBe(409);
    expect(await calls()).toBe('');

    for (const statusOverride of [{ running: true }, { unfinished_publish: true }, { last_round: { round: 2 } }]) {
      await status(statusOverride);
      expect((await post('owner', 'publish')).status).toBe(409);
    }
    expect(await calls()).not.toContain('\nworkspace\n');
    await status();
    await fs.writeFile(path.join(root, 'start-round'), '');
    expect((await post('owner', 'discard')).status).toBe(409);
    expect(await calls()).not.toContain('\nworkspace\n');
  });

  it('keeps the CLI exit code and both streams visible after a refusal', async () => {
    const res = await post('owner', 'publish');
    expect(res.status).toBe(422);
    expect(await res.json() as WorkspaceResult).toMatchObject({
      stage: { status: 'kept', workspaceKept: true },
      error: 'impl could not publish this workspace.',
      command: { code: 9, stdout: 'The repo changed at README\n', stderr: 'See the private checkout\n' },
    });
    expect(await calls()).toBe([
      'status', STAGE, '--repo', checkout, '--json', stateRoot, TOOL_PATH,
      'workspace', STAGE, 'publish', '--repo', checkout, stateRoot, TOOL_PATH, '',
    ].join('\n'));
  });
});
