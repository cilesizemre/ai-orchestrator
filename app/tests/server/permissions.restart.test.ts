import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { startServer } from '../../server/index.js';
import type { ClientCommand, ServerEvent } from '../../shared/protocol.js';
import type { LoggedEvent, SessionMeta, Team } from '../../shared/types.js';
import { buildTimeline } from '../../web/chat/timeline.js';

const execFileAsync = promisify(execFile);
const aiHome = path.resolve(import.meta.dirname, '../../..');
const scenariosDir = path.resolve(import.meta.dirname, '../fake-agent/scenarios');

async function initGitRepo(dir: string, branch = 'main'): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await execFileAsync('git', ['init', '-b', branch], { cwd: dir, shell: false });
  await fs.writeFile(path.join(dir, 'README.md'), 'hello\n', 'utf8');
  await execFileAsync('git', ['add', 'README.md'], { cwd: dir, shell: false });
  await execFileAsync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'],
    { cwd: dir, shell: false },
  );
}

function httpGetJson(port: number, token: string, reqPath: string): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function connectWs(port: number, token: string): Promise<{
  ws: WebSocket;
  received: ServerEvent[];
  waitForEvent: <T extends ServerEvent['type']>(
    predicate: (event: ServerEvent) => event is Extract<ServerEvent, { type: T }>,
  ) => Promise<Extract<ServerEvent, { type: T }>>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const received: ServerEvent[] = [];
    ws.on('message', (raw) => {
      received.push(JSON.parse(raw.toString('utf8')) as ServerEvent);
    });
    ws.once('error', reject);
    ws.once('open', () => {
      const waitForEvent = <T extends ServerEvent['type']>(
        predicate: (event: ServerEvent) => event is Extract<ServerEvent, { type: T }>,
      ): Promise<Extract<ServerEvent, { type: T }>> => {
        const existing = received.find(predicate);
        if (existing) {
          return Promise.resolve(existing);
        }
        return new Promise((res, rej) => {
          const timer = setTimeout(() => rej(new Error('Timed out waiting for WS event')), 5_000);
          const onMsg = (raw: WebSocket.RawData) => {
            const parsed = JSON.parse(raw.toString('utf8')) as ServerEvent;
            if (predicate(parsed)) {
              clearTimeout(timer);
              ws.off('message', onMsg);
              res(parsed);
            }
          };
          ws.on('message', onMsg);
        });
      };
      resolve({ ws, received, waitForEvent });
    });
  });
}

describe('permissions across restart', () => {
  let tempDir: string;
  let dataDir: string;
  let repoDir: string;
  let rootsFile: string;

  const agyTeam: Team = {
    coordinator: { backend: 'agy', model: 'neon', effort: 'high', mode: 'auto' },
    implementers: [{ backend: 'opencode', maxEffort: 'high' }],
  };

  beforeEach(async () => {
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-perm-restart-')));
    dataDir = path.join(tempDir, 'data');
    repoDir = path.join(tempDir, 'repo');
    rootsFile = path.join(tempDir, 'roots');
    await fs.mkdir(dataDir, { recursive: true });
    await initGitRepo(repoDir, 'main');
    await fs.writeFile(rootsFile, `${tempDir}\n`, 'utf8');
  });

  afterEach(async () => {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('cancels an open permission request on shutdown, shows expired after restart, and refuses stale answers', async () => {
    const notifications: Array<{ title: string; body: string; sessionId?: string }> = [];
    const server1 = await startServer({
      dataDir,
      aiHome,
      rootsFile,
      baseEnv: {
        ...process.env,
        AI_ORCHESTRATOR_FAKE_AGENT: path.join(scenariosDir, 'permission.json'),
      },
    });
    server1.bus.on('notify', (payload) => notifications.push(payload));

    let sessionId = '';
    let permissionId = '';

    try {
      const { ws, waitForEvent } = await connectWs(server1.port, server1.token);
      const createCmd: ClientCommand = {
        type: 'session.create',
        requestId: 'req-create-restart',
        repo: repoDir,
        choice: { kind: 'current' },
        team: agyTeam,
        prompt: 'Run echo recorded',
      };
      ws.send(JSON.stringify(createCmd));

      const permReq = await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'permission.request' }> => e.type === 'permission.request',
      );
      sessionId = permReq.sessionId;
      permissionId = permReq.permissionId;

      await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.session.id === sessionId && e.session.status === 'waiting',
      );

      expect(notifications.some((n) => n.sessionId === sessionId)).toBe(true);

      const expiredPromise = waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'permission.resolved' }> =>
          e.type === 'permission.resolved' && e.permissionId === permissionId && e.outcome === 'expired',
      );

      await server1.close();
      await expiredPromise;
      ws.close();
    } catch (err) {
      await server1.close();
      throw err;
    }

    const server2 = await startServer({
      dataDir,
      aiHome,
      rootsFile,
      baseEnv: {
        ...process.env,
        AI_ORCHESTRATOR_FAKE_AGENT: path.join(scenariosDir, 'hello.json'),
      },
    });

    try {
      const sessionsRes = await httpGetJson(server2.port, server2.token, '/api/sessions');
      expect(sessionsRes.status).toBe(200);
      const sessions = sessionsRes.body as SessionMeta[];
      const restarted = sessions.find((s) => s.id === sessionId);
      expect(restarted?.status).toBe('idle');

      const eventsRes = await httpGetJson(server2.port, server2.token, `/api/sessions/${sessionId}/events`);
      expect(eventsRes.status).toBe(200);
      const events = eventsRes.body as LoggedEvent[];
      const timeline = buildTimeline(events);
      const permItems = timeline.filter((item) => item.kind === 'permission');
      expect(permItems).toHaveLength(1);
      expect(permItems[0]?.state).toBe('expired');

      const { ws, waitForEvent } = await connectWs(server2.port, server2.token);
      const staleAnswer: ClientCommand = {
        type: 'permission.answer',
        requestId: 'req-stale-answer',
        sessionId,
        permissionId,
        optionId: 'allow',
      };
      ws.send(JSON.stringify(staleAnswer));

      const errEvent = await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'command.error' }> =>
          e.type === 'command.error' && e.requestId === 'req-stale-answer',
      );
      expect(errEvent.message).toMatch(/not found/i);

      const afterRes = await httpGetJson(server2.port, server2.token, `/api/sessions/${sessionId}/events`);
      const afterEvents = afterRes.body as LoggedEvent[];
      expect(afterEvents.some((e) => e.dir === 'app' && e.kind === 'permission.answered')).toBe(false);

      ws.close();
    } finally {
      await server2.close();
    }
  });

  it('checks the files of the earlier tool call when a saved edit rule would allow the request', async () => {
    await fs.writeFile(
      path.join(dataDir, 'settings.json'),
      JSON.stringify({
        permissionRules: [{ id: 'rule-src', repo: repoDir, kind: 'edit', pattern: 'src/**', createdAt: '2026-11-26T00:00:00.000Z' }],
      }),
      'utf8',
    );
    const server = await startServer({
      dataDir,
      aiHome,
      rootsFile,
      baseEnv: {
        ...process.env,
        AI_ORCHESTRATOR_FAKE_AGENT: path.join(scenariosDir, 'codex-edit-permission.json'),
      },
    });

    try {
      const { ws, received, waitForEvent } = await connectWs(server.port, server.token);
      ws.send(
        JSON.stringify({
          type: 'session.create',
          requestId: 'req-create-edit',
          repo: repoDir,
          choice: { kind: 'current' },
          team: agyTeam,
          prompt: 'Edit files',
        } satisfies ClientCommand),
      );

      const asked = await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'permission.request' }> => e.type === 'permission.request',
      );
      expect(asked.toolCall).toMatchObject({ toolCallId: 'edit-into-git' });
      expect(asked.rule).toBeUndefined();
      expect(received.some((e) => e.type === 'permission.resolved' && e.autoAllowed === true)).toBe(true);

      ws.send(
        JSON.stringify({
          type: 'permission.answer',
          requestId: 'req-deny-edit',
          sessionId: asked.sessionId,
          permissionId: asked.permissionId,
          optionId: 'deny',
        } satisfies ClientCommand),
      );
      await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.session.id === asked.sessionId && e.session.status === 'idle',
      );
      ws.close();
    } finally {
      await server.close();
    }
  });

  it('emits notify on turn end from running to idle', async () => {
    const notifications: Array<{ title: string; body: string; sessionId?: string }> = [];
    const server = await startServer({
      dataDir,
      aiHome,
      rootsFile,
      baseEnv: {
        ...process.env,
        AI_ORCHESTRATOR_FAKE_AGENT: path.join(scenariosDir, 'hello.json'),
      },
    });
    server.bus.on('notify', (payload) => notifications.push(payload));

    try {
      const { ws, waitForEvent } = await connectWs(server.port, server.token);
      ws.send(
        JSON.stringify({
          type: 'session.create',
          requestId: 'req-create-notify',
          repo: repoDir,
          choice: { kind: 'current' },
          team: agyTeam,
          prompt: 'Say hello',
        } satisfies ClientCommand),
      );

      const idleEvent = await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.session.status === 'idle',
      );
      expect(
        notifications.some((n) => n.sessionId === idleEvent.session.id && n.title === 'Turn finished'),
      ).toBe(true);
      ws.close();
    } finally {
      await server.close();
    }
  });
});
