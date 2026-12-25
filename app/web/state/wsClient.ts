import type { ClientCommand, ServerEvent } from '../../shared/protocol.js';
import { apiFetch, serverWebSocketProtocols } from './serverAuth.js';

export type ConnectionState = 'connecting' | 'connected' | 'disconnected' | 'expired';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type ClientCommandPayload = DistributiveOmit<ClientCommand, 'requestId'>;

const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 30_000;
const HTTP_UNAUTHORIZED = 401;

function generateRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function isServerEvent(value: unknown): value is ServerEvent {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string';
}

export class WsClient {
  private socket: WebSocket | null = null;
  private state: ConnectionState = 'disconnected';
  private active = false;
  private retryTimer: number | null = null;
  private retryDelayMs = RETRY_BASE_MS;
  private readonly pendingQueue: { requestId: string; serialized: string }[] = [];
  private readonly eventListeners = new Set<(event: ServerEvent) => void>();
  private readonly stateListeners = new Set<(state: ConnectionState) => void>();

  getState(): ConnectionState {
    return this.state;
  }

  connect(): void {
    if (this.active) {
      return;
    }
    this.active = true;
    this.openSocket();
  }

  disconnect(): void {
    this.active = false;
    this.stopSocket();
    this.setState('disconnected');
  }

  send(payload: ClientCommandPayload): string {
    const requestId = generateRequestId();
    const command = { ...payload, requestId } as ClientCommand;
    const serialized = JSON.stringify(command);
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(serialized);
    } else {
      this.pendingQueue.push({ requestId, serialized });
    }
    return requestId;
  }

  isQueued(requestId: string): boolean {
    return this.pendingQueue.some((item) => item.requestId === requestId);
  }

  onEvent(listener: (event: ServerEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  onState(listener: (state: ConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  private stopSocket(): void {
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.socket) {
      const sock = this.socket;
      this.socket = null;
      sock.close();
    }
    this.pendingQueue.length = 0;
  }

  private async expireIfUnauthorized(): Promise<void> {
    const response = await apiFetch('/api/health').catch(() => null);
    if (response?.status === HTTP_UNAUTHORIZED && this.active) {
      this.stopSocket();
      this.setState('expired');
    }
  }

  private scheduleRetry(): void {
    const delay = this.retryDelayMs;
    this.retryDelayMs = Math.min(delay * 2, RETRY_MAX_MS);
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      this.openSocket();
    }, delay);
  }

  private setState(next: ConnectionState): void {
    if (this.state === next) {
      return;
    }
    this.state = next;
    for (const listener of this.stateListeners) {
      listener(next);
    }
  }

  private openSocket(): void {
    if (!this.active) {
      return;
    }
    this.setState('connecting');
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${window.location.host}/ws`, serverWebSocketProtocols());
    this.socket = ws;
    let opened = false;

    ws.addEventListener('open', () => {
      if (!this.active || this.socket !== ws) {
        return;
      }
      opened = true;
      this.retryDelayMs = RETRY_BASE_MS;
      this.setState('connected');
      while (this.pendingQueue.length > 0 && ws.readyState === WebSocket.OPEN) {
        const next = this.pendingQueue.shift();
        if (next !== undefined) {
          ws.send(next.serialized);
        }
      }
    });

    ws.addEventListener('message', (msgEvent) => {
      if (!this.active || this.socket !== ws) {
        return;
      }
      try {
        const parsed: unknown = JSON.parse(String(msgEvent.data));
        if (!isServerEvent(parsed)) {
          return;
        }
        for (const listener of this.eventListeners) {
          listener(parsed);
        }
      } catch {
      }
    });

    ws.addEventListener('close', () => {
      if (!this.active || this.socket !== ws) {
        return;
      }
      this.socket = null;
      this.setState('disconnected');
      this.scheduleRetry();
      if (!opened) {
        void this.expireIfUnauthorized();
      }
    });

    ws.addEventListener('error', () => {
      if (this.active && this.socket === ws) {
        ws.close();
      }
    });
  }
}

export const wsClient = new WsClient();
