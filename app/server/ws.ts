import type http from 'node:http';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { MAX_CLIENT_MESSAGE_BYTES } from '../shared/attachmentLimits.js';
import type { ClientCommand, ServerEvent } from '../shared/protocol.js';
import { MAX_SESSION_TITLE_LENGTH, normalizeSessionTitle } from '../shared/sessionTitle.js';
import {
  isCoordinatorMode,
  type CheckoutChoice,
  type PromptAttachmentInput,
} from '../shared/types.js';
import { hasWebSocketToken, isAllowedHost, isAllowedOrigin, selectWebSocketProtocol } from './security.js';
import { parseTeam } from './teamInput.js';

export interface WsHub {
  broadcast(event: ServerEvent): void;
  close(): Promise<void>;
}

export interface AttachWsOptions {
  token: string;
  getPort: () => number;
  onCommand?: (command: ClientCommand) => Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isCheckoutChoice(value: unknown): value is CheckoutChoice {
  if (!isRecord(value)) {
    return false;
  }
  if (value.kind === 'current') {
    return true;
  }
  if (value.kind === 'worktree') {
    return value.slug === undefined || typeof value.slug === 'string';
  }
  return false;
}

function parseAttachments(value: unknown): PromptAttachmentInput[] | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    return null;
  }
  const result: PromptAttachmentInput[] = [];
  for (const item of value) {
    if (
      !isRecord(item) ||
      !isNonEmptyString(item.name) ||
      typeof item.mimeType !== 'string' ||
      typeof item.size !== 'number' ||
      !Number.isFinite(item.size) ||
      item.size < 0
    ) {
      return null;
    }
    const hasData = typeof item.dataBase64 === 'string';
    const hasPath = typeof item.path === 'string' && item.path.length > 0;
    if (!hasData && !hasPath) {
      return null;
    }
    result.push({
      name: item.name,
      mimeType: item.mimeType,
      size: item.size,
      ...(hasData ? { dataBase64: item.dataBase64 as string } : {}),
      ...(hasPath ? { path: item.path as string } : {}),
    });
  }
  return result;
}

export function parseClientCommand(raw: RawData | string): { command: ClientCommand } | { requestId: string; error: string } {
  let parsed: unknown;
  try {
    const text = typeof raw === 'string' ? raw : raw.toString('utf8');
    parsed = JSON.parse(text);
  } catch {
    return { requestId: '', error: 'Invalid JSON command' };
  }

  if (!isRecord(parsed)) {
    return { requestId: '', error: 'Command must be a JSON object' };
  }

  const requestId = typeof parsed.requestId === 'string' ? parsed.requestId : '';
  if (!requestId) {
    return { requestId: '', error: 'Missing requestId' };
  }

  switch (parsed.type) {
    case 'session.create': {
      const team = parseTeam(parsed.team);
      const attachments = parseAttachments(parsed.attachments);
      if (
        !isNonEmptyString(parsed.repo) ||
        !isCheckoutChoice(parsed.choice) ||
        !team ||
        typeof parsed.prompt !== 'string' ||
        attachments === null
      ) {
        return { requestId, error: 'Invalid session.create payload' };
      }
      return {
        command: {
          type: 'session.create',
          requestId,
          repo: parsed.repo,
          choice: parsed.choice,
          team,
          prompt: parsed.prompt,
          ...(attachments && attachments.length > 0 ? { attachments } : {}),
        },
      };
    }
    case 'session.open':
    case 'session.cancel':
    case 'session.close':
    case 'session.reopen':
    case 'worktree.remove': {
      if (!isNonEmptyString(parsed.sessionId)) {
        return { requestId, error: `Invalid ${parsed.type} payload` };
      }
      return {
        command: {
          type: parsed.type,
          requestId,
          sessionId: parsed.sessionId,
        },
      };
    }
    case 'worktree.merge': {
      if (!isNonEmptyString(parsed.sessionId) || !isNonEmptyString(parsed.previewId)) {
        return { requestId, error: 'A merge preview is required before confirming the merge' };
      }
      return {
        command: {
          type: 'worktree.merge',
          requestId,
          sessionId: parsed.sessionId,
          previewId: parsed.previewId,
        },
      };
    }
    case 'session.markDone':
    case 'session.delete': {
      if (
        !isNonEmptyString(parsed.sessionId) ||
        typeof parsed.removeWorktree !== 'boolean' ||
        (parsed.force !== undefined && typeof parsed.force !== 'boolean')
      ) {
        return { requestId, error: `Invalid ${parsed.type} payload` };
      }
      return {
        command: {
          type: parsed.type,
          requestId,
          sessionId: parsed.sessionId,
          removeWorktree: parsed.removeWorktree,
          ...(parsed.force !== undefined ? { force: parsed.force } : {}),
        },
      };
    }
    case 'session.rename': {
      if (!isNonEmptyString(parsed.sessionId)) return { requestId, error: 'Invalid session.rename payload' };
      const title = normalizeSessionTitle(parsed.title);
      if (!title) return { requestId, error: `Enter a session title from 1 to ${MAX_SESSION_TITLE_LENGTH} characters on one line.` };
      return { command: { type: 'session.rename', requestId, sessionId: parsed.sessionId, title } };
    }
    case 'session.prompt': {
      const attachments = parseAttachments(parsed.attachments);
      if (!isNonEmptyString(parsed.sessionId) || typeof parsed.text !== 'string' || attachments === null) {
        return { requestId, error: 'Invalid session.prompt payload' };
      }
      return {
        command: {
          type: 'session.prompt',
          requestId,
          sessionId: parsed.sessionId,
          text: parsed.text,
          ...(attachments && attachments.length > 0 ? { attachments } : {}),
        },
      };
    }
    case 'session.setMode': {
      if (!isNonEmptyString(parsed.sessionId) || !isCoordinatorMode(parsed.mode)) {
        return { requestId, error: 'Invalid session.setMode payload' };
      }
      return {
        command: {
          type: 'session.setMode',
          requestId,
          sessionId: parsed.sessionId,
          mode: parsed.mode,
        },
      };
    }
    case 'permission.answer': {
      if (
        !isNonEmptyString(parsed.sessionId) ||
        !isNonEmptyString(parsed.permissionId) ||
        (parsed.optionId !== null && typeof parsed.optionId !== 'string') ||
        (parsed.alwaysAllow !== undefined && typeof parsed.alwaysAllow !== 'boolean')
      ) {
        return { requestId, error: 'Invalid permission.answer payload' };
      }
      return {
        command: {
          type: 'permission.answer',
          requestId,
          sessionId: parsed.sessionId,
          permissionId: parsed.permissionId,
          optionId: parsed.optionId,
          ...(parsed.alwaysAllow !== undefined ? { alwaysAllow: parsed.alwaysAllow } : {}),
        },
      };
    }
    default:
      return { requestId, error: `Unknown command type: ${String(parsed.type)}` };
  }
}

function sendEvent(ws: WebSocket, event: ServerEvent): void {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(event));
  }
}

export function attachWebSocketServer(httpServer: http.Server, opts: AttachWsOptions): WsHub {
  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: selectWebSocketProtocol,
    maxPayload: MAX_CLIENT_MESSAGE_BYTES,
  });
  const clients = new Set<WebSocket>();

  httpServer.on('upgrade', (req, socket, head) => {
    const port = opts.getPort();
    if (!isAllowedHost(req.headers.host, port) || !isAllowedOrigin(req.headers.origin, port)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const pathname = new URL(req.url ?? '/', `http://127.0.0.1:${port}`).pathname;
    if (pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (!hasWebSocketToken(req.headers, opts.token)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      clients.add(ws);
      ws.on('message', (data) => {
        const parsed = parseClientCommand(data);
        if ('error' in parsed) {
          sendEvent(ws, { type: 'command.error', requestId: parsed.requestId, message: parsed.error });
          return;
        }
        if (!opts.onCommand) {
          sendEvent(ws, {
            type: 'command.error',
            requestId: parsed.command.requestId,
            message: 'Command handler is not configured',
          });
          return;
        }
        void opts.onCommand(parsed.command).catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          sendEvent(ws, { type: 'command.error', requestId: parsed.command.requestId, message });
        });
      });
      ws.on('error', () => {
        clients.delete(ws);
      });
      ws.on('close', () => {
        clients.delete(ws);
      });
    });
  });

  return {
    broadcast(event: ServerEvent): void {
      const serialized = JSON.stringify(event);
      for (const client of clients) {
        if (client.readyState === client.OPEN) {
          client.send(serialized);
        }
      }
    },
    async close(): Promise<void> {
      for (const client of clients) {
        client.close(1001, 'server shutting down');
      }
      clients.clear();
      await new Promise<void>((resolve, reject) => {
        wss.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
      });
    },
  };
}
