import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { startServer, type RunningServer } from '../../server/index.js';
import { attachWebSocketServer, type WsHub } from '../../server/ws.js';
import { MAX_CLIENT_MESSAGE_BYTES } from '../../shared/attachmentLimits.js';
import type { ClientCommand, ServerEvent } from '../../shared/protocol.js';
import { webSocketProtocols, WS_PROTOCOL } from '../../shared/wsAuth.js';

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function rawGet(port: number, reqPath: string, headers: Record<string, string> = {}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method: 'GET',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function upgradeStatus(
  port: number,
  opts: { protocols?: string[]; headers?: Record<string, string> } = {},
): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, opts.protocols ?? [], { headers: opts.headers });
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    ws.once('message', () => reject(new Error('Unauthorized socket received an event')));
    ws.once('open', () => reject(new Error('Unauthorized socket opened')));
  });
}

describe('server security', () => {
  let server: RunningServer;
  let dataDir: string;
  let staticDir: string;

  beforeAll(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-sec-data-'));
    staticDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-sec-web-'));
    await fs.writeFile(path.join(staticDir, 'index.html'), '<!doctype html><title>ai-orchestrator</title>', 'utf8');
    server = await startServer({ dataDir, staticDir });
  });

  afterAll(async () => {
    if (server) {
      await server.close();
    }
    if (dataDir) {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
    if (staticDir) {
      await fs.rm(staticDir, { recursive: true, force: true });
    }
  });

  it('rejects requests without a token with 401', async () => {
    const res = await rawGet(server.port, '/api/health');
    expect(res.status).toBe(401);
  });

  it('rejects requests with a wrong token with 401', async () => {
    const res = await rawGet(server.port, '/api/health', {
      Authorization: 'Bearer wrong-token',
    });
    expect(res.status).toBe(401);
  });

  it('rejects requests with a non-loopback Host header with 403', async () => {
    const res = await rawGet(server.port, '/api/health', {
      Host: 'evil.com',
      Authorization: `Bearer ${server.token}`,
    });
    expect(res.status).toBe(403);
  });

  it('rejects a WS upgrade without a token with 401 before any event', async () => {
    expect(await upgradeStatus(server.port)).toBe(401);
  });

  it('rejects a WS upgrade with a wrong subprotocol token or a wrong Bearer token with 401', async () => {
    expect(await upgradeStatus(server.port, { protocols: webSocketProtocols('wrong-token') })).toBe(401);
    expect(await upgradeStatus(server.port, { headers: { Authorization: 'Bearer wrong-token' } })).toBe(401);
  });

  it('accepts a WS upgrade with the subprotocol token and answers only with the app subprotocol', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, webSocketProtocols(server.token));
    let response: http.IncomingMessage | undefined;
    ws.once('upgrade', (res) => {
      response = res;
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    expect(ws.protocol).toBe(WS_PROTOCOL);
    expect(response?.headers['sec-websocket-protocol']).toBe(WS_PROTOCOL);
    ws.close();
  });

  it('returns {ok: true} on GET /api/health with a valid Bearer token', async () => {
    const res = await rawGet(server.port, '/api/health', {
      Authorization: `Bearer ${server.token}`,
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true });
  });

  it('serves the static index without a token and sets no cookie', async () => {
    const page = await rawGet(server.port, '/');
    expect(page.status).toBe(200);
    expect(page.body).toContain('<title>ai-orchestrator</title>');
    expect(page.headers['set-cookie']).toBeUndefined();
  });

  it('builds the launch URL with the token in the fragment only', () => {
    const launch = new URL(server.url);
    expect(launch.search).toBe('');
    expect(launch.hash).toBe(`#token=${server.token}`);
  });

  it('ignores the old ?token= query and auth cookies', async () => {
    const pageWithQuery = await rawGet(server.port, `/?token=${server.token}`);
    expect(pageWithQuery.headers['set-cookie']).toBeUndefined();
    expect((await rawGet(server.port, `/api/health?token=${server.token}`)).status).toBe(401);

    for (const name of ['ai_orchestrator_token', `ai_orchestrator_token_${server.port}`]) {
      const res = await rawGet(server.port, '/api/health', { Cookie: `${name}=${server.token}` });
      expect(res.status, name).toBe(401);
      expect(await upgradeStatus(server.port, { headers: { Cookie: `${name}=${server.token}` } }), name).toBe(401);
    }
  });

  it('sends a Content-Security-Policy that allows only local scripts, styles, images and the app socket', async () => {
    const page = await rawGet(server.port, '/');
    expect(page.status).toBe(200);
    const policy = String(page.headers['content-security-policy'] ?? '');
    const directives = new Map(policy.split(';').map((part) => {
      const [name, ...values] = part.trim().split(/\s+/);
      return [name, values.join(' ')] as const;
    }));
    expect(directives.get('default-src')).toBe("'self'");
    expect(directives.get('script-src')).toBe("'self'");
    expect(directives.get('style-src')).toBe("'self'");
    expect(directives.get('img-src')).toBe("'self' data: blob:");
    expect(directives.get('connect-src')).toBe(`'self' ws://127.0.0.1:${server.port} ws://localhost:${server.port}`);
    expect(directives.get('object-src')).toBe("'none'");

    const unauthorized = await rawGet(server.port, '/api/health');
    expect(unauthorized.headers['content-security-policy']).toBe(policy);
  });
});

describe('ws command parsing', () => {
  let httpServer: http.Server;
  let wsHub: WsHub;
  let port = 0;
  const token = 'ws-parse-test-token';
  const received: ClientCommand[] = [];

  beforeAll(async () => {
    httpServer = http.createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    wsHub = attachWebSocketServer(httpServer, {
      token,
      getPort: () => port,
      onCommand: async (command) => {
        received.push(command);
      },
    });
    await new Promise<void>((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => {
        const addr = httpServer.address();
        if (addr && typeof addr === 'object') {
          port = addr.port;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await wsHub.close();
    httpServer.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      httpServer.close((err) => (err ? reject(err) : resolve()));
    });
  });

  async function openClient(): Promise<{
    ws: WebSocket;
    nextEvent: () => Promise<ServerEvent>;
  }> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    const nextEvent = (): Promise<ServerEvent> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for WS event')), 2_000);
        ws.once('message', (raw) => {
          clearTimeout(timer);
          resolve(JSON.parse(raw.toString('utf8')) as ServerEvent);
        });
      });
    return { ws, nextEvent };
  }

  async function waitForCommand(requestId: string): Promise<ClientCommand> {
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const match = received.find((c) => c.requestId === requestId);
      if (match) {
        return match;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for command ${requestId}`);
  }

  it('accepts valid session.setMode and rejects unknown modes or missing sessionId', async () => {
    const { ws, nextEvent } = await openClient();
    try {
      ws.send(JSON.stringify({ type: 'session.setMode', requestId: 'req-mode-ok', sessionId: 'sess-1', mode: 'plan' }));
      const parsed = await waitForCommand('req-mode-ok');
      expect(parsed).toEqual({
        type: 'session.setMode',
        requestId: 'req-mode-ok',
        sessionId: 'sess-1',
        mode: 'plan',
      });

      const badModePromise = nextEvent();
      ws.send(
        JSON.stringify({
          type: 'session.setMode',
          requestId: 'req-mode-bad',
          sessionId: 'sess-1',
          mode: 'bypassPermissions',
        }),
      );
      expect(await badModePromise).toEqual({
        type: 'command.error',
        requestId: 'req-mode-bad',
        message: 'Invalid session.setMode payload',
      });

      const missingIdPromise = nextEvent();
      ws.send(JSON.stringify({ type: 'session.setMode', requestId: 'req-mode-noid', mode: 'auto' }));
      expect(await missingIdPromise).toEqual({
        type: 'command.error',
        requestId: 'req-mode-noid',
        message: 'Invalid session.setMode payload',
      });

      expect(received.some((c) => c.requestId === 'req-mode-bad' || c.requestId === 'req-mode-noid')).toBe(false);
    } finally {
      ws.close();
    }
  });

  it('normalizes missing coordinator mode on session.create to auto and rejects bypassPermissions', async () => {
    const { ws, nextEvent } = await openClient();
    try {
      ws.send(
        JSON.stringify({
          type: 'session.create',
          requestId: 'req-create-legacy',
          repo: '/tmp/repo',
          choice: { kind: 'current' },
          team: {
            coordinator: { backend: 'agy', model: 'neon', effort: 'high' },
            implementers: [{ backend: 'opencode', maxEffort: 'high' }],
          },
          prompt: 'Hello',
        }),
      );
      const parsed = await waitForCommand('req-create-legacy');
      expect(parsed.type).toBe('session.create');
      if (parsed.type === 'session.create') {
        expect(parsed.team.coordinator.mode).toBe('auto');
      }

      const badCreatePromise = nextEvent();
      ws.send(
        JSON.stringify({
          type: 'session.create',
          requestId: 'req-create-bypass',
          repo: '/tmp/repo',
          choice: { kind: 'current' },
          team: {
            coordinator: { backend: 'agy', model: 'neon', effort: 'high', mode: 'bypassPermissions' },
            implementers: [{ backend: 'opencode', maxEffort: 'high' }],
          },
          prompt: 'Hello',
        }),
      );
      expect(await badCreatePromise).toEqual({
        type: 'command.error',
        requestId: 'req-create-bypass',
        message: 'Invalid session.create payload',
      });
      expect(received.some((c) => c.requestId === 'req-create-bypass')).toBe(false);
    } finally {
      ws.close();
    }
  });

  it('keeps subscription ids on session.create and rejects empty ones', async () => {
    const { ws, nextEvent } = await openClient();
    const createWith = (requestId: string, coordinatorId: unknown, implementerId: unknown): string =>
      JSON.stringify({
        type: 'session.create',
        requestId,
        repo: '/tmp/repo',
        choice: { kind: 'current' },
        team: {
          coordinator: { backend: 'agy', model: 'neon', effort: 'high', mode: 'auto', subscriptionId: coordinatorId },
          implementers: [{ backend: 'opencode', maxEffort: 'high', subscriptionId: implementerId }],
        },
        prompt: 'Hello',
      });
    try {
      ws.send(createWith('req-create-subs', 'claude-work', 'opencode'));
      const parsed = await waitForCommand('req-create-subs');
      expect(parsed.type === 'session.create' && parsed.team).toEqual({
        coordinator: { backend: 'agy', model: 'neon', effort: 'high', mode: 'auto', subscriptionId: 'claude-work' },
        implementers: [{ backend: 'opencode', maxEffort: 'high', subscriptionId: 'opencode' }],
      });

      ws.send(createWith('req-create-no-subs', undefined, undefined));
      const withoutIds = await waitForCommand('req-create-no-subs');
      expect(withoutIds.type === 'session.create' && withoutIds.team.coordinator).not.toHaveProperty('subscriptionId');
      expect(withoutIds.type === 'session.create' && withoutIds.team.implementers[0]).not.toHaveProperty(
        'subscriptionId',
      );

      for (const [requestId, coordinatorId, implementerId] of [
        ['req-create-empty-coordinator', '', undefined],
        ['req-create-bad-implementer', undefined, 7],
      ] as const) {
        const errorPromise = nextEvent();
        ws.send(createWith(requestId, coordinatorId, implementerId));
        expect(await errorPromise).toEqual({
          type: 'command.error',
          requestId,
          message: 'Invalid session.create payload',
        });
      }
    } finally {
      ws.close();
    }
  });

  it('closes a socket that sends a message over the size limit and keeps serving new ones', async () => {
    const { ws } = await openClient();
    const closeCode = new Promise<number>((resolve) => {
      ws.once('close', (code) => resolve(code));
    });
    ws.send('x'.repeat(MAX_CLIENT_MESSAGE_BYTES + 1));
    expect(await closeCode).toBe(1009);

    const next = await openClient();
    try {
      next.ws.send(JSON.stringify({ type: 'session.setMode', requestId: 'req-after-oversize', sessionId: 'sess-1', mode: 'plan' }));
      expect((await waitForCommand('req-after-oversize')).type).toBe('session.setMode');
    } finally {
      next.ws.close();
    }
  }, 30_000);
});
