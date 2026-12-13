import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createImplRunner } from '../../server/cli/implRunner.js';
import { startServer, type RunningServer } from '../../server/index.js';
import { EventLog } from '../../server/sessions/eventLog.js';
import { SessionStore } from '../../server/sessions/sessionStore.js';
import type { StageLogEvent } from '../../shared/stageLogs.js';
import type { SessionMeta } from '../../shared/types.js';

const STAGE = 'stage-with-logs';
const TOOL_PATH = '/usr/bin:/bin';
let root: string;
let aiHome: string;
let checkout: string;
let stateRoot: string;
let rootsFile: string;
let server: RunningServer;

const logUrl = (session = 'owner', stage = STAGE, query = 'round=1') =>
  `http://127.0.0.1:${server.port}/api/sessions/${session}/stages/${stage}/logs?${query}`;
const authorization = () => ({ Authorization: `Bearer ${server.token}` });
const calls = () => fs.readFile(path.join(root, 'args'), 'utf8').catch(() => '');

function running(pid: string): boolean {
  try {
    return !execFileSync('/bin/ps', ['-p', pid, '-o', 'stat='], { encoding: 'utf8' }).trim().startsWith('Z');
  } catch {
    return false;
  }
}

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'desktop-stage-logs-')));
  aiHome = path.join(root, 'cli install');
  checkout = path.join(root, 'checkout with spaces');
  stateRoot = path.join(root, 'stage state');
  rootsFile = path.join(root, 'roots');
  const dataDir = path.join(root, 'data');
  const stageDir = path.join(stateRoot, STAGE);
  await Promise.all([
    fs.mkdir(checkout),
    fs.mkdir(path.join(aiHome, 'bin'), { recursive: true }),
    fs.mkdir(path.join(stageDir, 'round-1'), { recursive: true }),
    fs.mkdir(path.join(stageDir, 'round-2'), { recursive: true }),
  ]);
  await fs.writeFile(path.join(stageDir, 'repo'), checkout + '\n');
  await fs.writeFile(path.join(stageDir, 'round-1/summary.json'), JSON.stringify({ round: 1, status: 'quota' }));
  await fs.cp(stageDir, path.join(stateRoot, 'wrong-checkout-stage'), { recursive: true });
  await fs.writeFile(path.join(aiHome, 'bin', 'impl'), [
    '#!/bin/sh',
    '[ "$1" = logs ] || exit 0',
    'printf "%s\\n" "$@" "$PWD" "$PATH" "$AI_ORCHESTRATOR_STATE_ROOT" "$AI_ORCHESTRATOR_ROOTS_FILE" >> "$TEST_ROOT/args"',
    'if [ "$7" = --follow ]; then',
    '  sleep 30 &',
    '  printf "%s\\n" "$$" "$!" > "$TEST_ROOT/pids"',
    '  printf "initial live line\\n"',
    '  while [ ! -f "$TEST_ROOT/append" ]; do sleep 0.05; done',
    '  printf "later live line\\n"',
    '  wait',
    'elif [ -f "$TEST_ROOT/flood" ]; then',
    '  head -c 3145728 /dev/zero | tr "\\000" x',
    'else',
    '  printf "round: %s\\n" "$4"',
    '  printf "Readable CLI error\\n" >&2',
    '  exit 9',
    'fi',
  ].join('\n'), { mode: 0o700 });

  const store = await SessionStore.open(dataDir);
  const now = new Date().toISOString();
  const meta: SessionMeta = {
    id: 'owner', title: 'Round logs', repo: checkout,
    checkout: { kind: 'current', path: checkout, branch: 'main' }, acpSessionId: null,
    team: { coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto' }, implementers: [] },
    mode: 'auto', status: 'disconnected', doneAt: now, createdAt: now, updatedAt: now,
  };
  await store.put(meta);
  await store.put({ ...meta, id: 'other-session' });
  await store.put({ ...meta, id: 'wrong-checkout', checkout: { ...meta.checkout, path: root } });
  const ownership = new EventLog(path.join(dataDir, 'stage-owners.jsonl'));
  for (const [stageId, sessionId] of [[STAGE, 'owner'], ['wrong-checkout-stage', 'wrong-checkout']]) {
    ownership.append({ dir: 'app', kind: 'stage.linked', payload: { stageId, sessionId, toolCallId: null } });
  }

  server = await startServer({
    aiHome, dataDir, stateRoot, rootsFile, quotaImplBin: '/usr/bin/true', getPath: async () => TOOL_PATH,
    baseEnv: () => ({ HOME: root, TEST_ROOT: root, AI_ORCHESTRATOR_STATE_ROOT: '/ignored' }),
  });
});

afterEach(async () => {
  await server?.close();
  if (root) await fs.rm(root, { recursive: true, force: true });
});

it('authenticates and restricts logs to an owned stage, session checkout and exact round', async () => {
  expect((await fetch(logUrl())).status).toBe(401);
  const headers = authorization();
  expect((await fetch(logUrl(), { headers: { ...headers, Origin: 'https://elsewhere.example' } })).status).toBe(403);
  expect((await fetch(logUrl('other-session'), { headers })).status).toBe(404);
  expect((await fetch(logUrl('wrong-checkout', 'wrong-checkout-stage'), { headers })).status).toBe(404);
  expect((await fetch(logUrl('owner', STAGE, 'round=3'), { headers })).status).toBe(404);
  for (const query of ['', 'round=0', 'round=9007199254740993', 'round=2&round=1', 'round=--raw']) {
    expect((await fetch(logUrl('owner', STAGE, query), { headers })).status).toBe(400);
  }
  expect((await fetch(logUrl('owner', '%2e%2e%2fescape'), { headers })).status).toBe(400);
  expect(await calls()).toBe('');
});

it.each(['round-1/stderr.log', 'round-1/summary.json', 'repo'])('rejects a symlinked %s before starting the CLI', async (name) => {
  const file = path.join(stateRoot, STAGE, name);
  const elsewhere = path.join(root, 'unrelated');
  await fs.writeFile(elsewhere, `${checkout}\n`);
  await fs.rm(file, { force: true });
  await fs.symlink(elsewhere, file);

  expect((await fetch(logUrl(), { headers: authorization() })).status).toBe(404);
  expect(await calls()).toBe('');
});

it.each(['round-1', '.'])('rejects a symlinked stage or round directory (%s)', async (name) => {
  const directory = path.join(stateRoot, STAGE, name);
  const elsewhere = path.join(root, 'unrelated');
  await fs.rename(directory, elsewhere);
  await fs.symlink(elsewhere, directory);

  expect((await fetch(logUrl(), { headers: authorization() })).status).toBe(404);
  expect(await calls()).toBe('');
});

it('rejects a nonregular stderr log before starting the CLI', async () => {
  await fs.mkdir(path.join(stateRoot, STAGE, 'round-1', 'stderr.log'));
  expect((await fetch(logUrl(), { headers: authorization() })).status).toBe(404);
  expect(await calls()).toBe('');
});

it('uses the configured CLI and fixed argv for a past round, and returns stderr and the exit code', async () => {
  const res = await fetch(logUrl('owner', STAGE, 'round=1&raw=1&repo=/tmp/unowned&follow=1'), { headers: authorization() });
  expect(res.status).toBe(200);
  expect(res.headers.get('Cache-Control')).toBe('no-store');
  const events = (await res.text()).trimEnd().split('\n').map((line) => JSON.parse(line) as StageLogEvent);
  expect(events[0]).toEqual({ type: 'start', following: false });
  expect(events).toContainEqual({ type: 'stdout', text: 'round: 1\n' });
  expect(events).toContainEqual({ type: 'stderr', text: 'Readable CLI error\n' });
  expect(events.at(-1)).toEqual({ type: 'end', error: 'impl logs exited with code 9.' });
  expect(await calls()).toBe(['logs', STAGE, '--round', '1', '--repo', checkout, checkout, TOOL_PATH, stateRoot, rootsFile, ''].join('\n'));
});

it('streams the latest running round before it exits and stops the command and its helper on disconnect', async () => {
  const controller = new AbortController();
  const response = await fetch(logUrl('owner', STAGE, 'round=2'), { headers: authorization(), signal: controller.signal });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let output = '';
  async function receive(text: string) {
    while (!output.includes(text)) {
      const next = await reader.read();
      expect(next.done).toBe(false);
      output += decoder.decode(next.value, { stream: true });
    }
  }
  try {
    await receive('initial live line');
    expect(output).toContain('"following":true');
    const pids = (await fs.readFile(path.join(root, 'pids'), 'utf8')).trim().split('\n');
    expect(pids.map(running)).toEqual([true, true]);
    await fs.writeFile(path.join(root, 'append'), '');
    await receive('later live line');
    expect(await calls()).toContain(`--repo\n${checkout}\n--follow\n`);
    controller.abort();
    await expect.poll(() => pids.map(running)).toEqual([false, false]);
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
});

it('bounds the total streamed output and command duration', async () => {
  await fs.writeFile(path.join(root, 'flood'), '');
  const res = await fetch(logUrl(), { headers: authorization() });
  const events = (await res.text()).trimEnd().split('\n').map((line) => JSON.parse(line) as StageLogEvent);
  expect(events.at(-1)).toEqual({ type: 'end', error: 'The stage log exceeded the 2 MiB output limit.' });
  const size = events.reduce((total, event) => total + ('text' in event ? Buffer.byteLength(event.text) : 0), 0);
  expect(size).toBeLessThanOrEqual(2 * 1024 * 1024);
  const runner = createImplRunner({ aiHome, stateRoot, getPath: () => new Promise(() => {}) });
  expect(await runner.stream(['logs', STAGE], {
    timeoutMs: 50, signal: new AbortController().signal, onOutput: () => {},
  })).toEqual({ code: 'TIMEOUT', error: 'The stage log exceeded the time limit.' });
});
