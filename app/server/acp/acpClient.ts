import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import {
  client,
  ndJsonStream,
  PROTOCOL_VERSION,
  type AnyMessage,
  type ClientConnection,
  type ContentBlock,
  type LoadSessionRequest,
  type NewSessionRequest,
  type Stream,
} from '@agentclientprotocol/sdk';
import type { LaunchSpec } from './launchers.js';

export type PermissionAnswer = { optionId: string } | { cancelled: true };

export interface ClientHandlers {
  onUpdate(sessionId: string, update: unknown): void;
  onPermission(req: unknown): Promise<PermissionAnswer>;
  onRaw(dir: 'in' | 'out', message: unknown): void;
}

export interface ExitInfo {
  code: number | null;
  signal: string | null;
  stderrTail: string[];
}

export interface NewSessionParams {
  cwd: string;
  systemPrompt?: string;
  meta?: Record<string, unknown>;
}

export interface NewSessionResult {
  sessionId: string;
  configOptions: unknown[];
  modes: unknown;
}

export interface StartOptions {
  onSpawn?: (client: AcpClient) => void;
  startupTimeoutMs?: number;
}

const MAX_STDERR_LINES = 50;
const CLOSE_TERM_MS = 1_000;
const CLOSE_KILL_MS = 2_000;
const GROUP_POLL_MS = 50;
const DEFAULT_STARTUP_TIMEOUT_MS = 120_000;

const liveProcessGroups = new Set<number>();
let exitCleanupInstalled = false;

function signalProcessGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

function killLiveProcessGroups(): void {
  for (const pid of liveProcessGroups) {
    signalProcessGroup(pid, 'SIGKILL');
  }
}

function trackProcessGroup(pid: number): void {
  liveProcessGroups.add(pid);
  if (!exitCleanupInstalled) {
    exitCleanupInstalled = true;
    process.once('exit', killLiveProcessGroups);
  }
}

function forgetEmptyProcessGroup(pid: number | undefined): void {
  if (pid !== undefined && !signalProcessGroup(pid, 0)) {
    liveProcessGroups.delete(pid);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

function formatSeconds(ms: number): string {
  const seconds = ms / 1000;
  return `${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
}

function nodeToWebWritable(nodeStream: Writable): WritableStream<Uint8Array> {
  return new WritableStream<Uint8Array>({
    write(chunk) {
      return new Promise((resolve, reject) => {
        if (nodeStream.destroyed || nodeStream.writableEnded) {
          reject(new Error('Agent stdin is closed'));
          return;
        }
        nodeStream.write(chunk, (err) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
      });
    },
  });
}

function nodeToWebReadable(nodeStream: Readable): ReadableStream<Uint8Array> {
  let closed = false;
  let onData: ((chunk: Buffer | string) => void) | null = null;
  let onEnd: (() => void) | null = null;
  let onError: ((err: Error) => void) | null = null;

  const detach = (): void => {
    if (onData) {
      nodeStream.off('data', onData);
      onData = null;
    }
    if (onEnd) {
      nodeStream.off('end', onEnd);
      onEnd = null;
    }
    if (onError) {
      nodeStream.off('error', onError);
      onError = null;
    }
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      onData = (chunk: Buffer | string) => {
        if (closed) {
          return;
        }
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        controller.enqueue(new Uint8Array(bytes));
      };
      onEnd = () => {
        if (closed) {
          return;
        }
        closed = true;
        detach();
        controller.close();
      };
      onError = (err: Error) => {
        if (closed) {
          return;
        }
        closed = true;
        detach();
        controller.error(err);
      };
      nodeStream.on('data', onData);
      nodeStream.on('end', onEnd);
      nodeStream.on('error', onError);
    },
    cancel() {
      closed = true;
      detach();
    },
  });
}

function tapStream(base: Stream, onRaw: (dir: 'in' | 'out', message: unknown) => void): Stream {
  const readable = base.readable.pipeThrough(
    new TransformStream<AnyMessage, AnyMessage>({
      transform(message, controller) {
        onRaw('in', message);
        controller.enqueue(message);
      },
    }),
  );

  const writable = new WritableStream<AnyMessage>({
    async write(message) {
      onRaw('out', message);
      const writer = base.writable.getWriter();
      try {
        await writer.write(message);
      } finally {
        writer.releaseLock();
      }
    },
    close() {
      return base.writable.close();
    },
    abort(reason) {
      return base.writable.abort(reason);
    },
  });

  return { readable, writable };
}

export class AcpClient {
  private readonly child: ChildProcessByStdio<Writable, Readable, Readable>;
  private readonly connection: ClientConnection;
  private readonly stderrLines: string[] = [];
  private stderrRemainder = '';
  private readonly exitListeners = new Set<(info: ExitInfo) => void>();
  private exitInfo: ExitInfo | null = null;
  private readonly exitPromise: Promise<ExitInfo>;
  private closingPromise: Promise<void> | null = null;
  private readonly startupTimeoutMs: number;

  private constructor(
    child: ChildProcessByStdio<Writable, Readable, Readable>,
    handlers: ClientHandlers,
    startupTimeoutMs: number,
  ) {
    this.child = child;
    this.startupTimeoutMs = startupTimeoutMs;
    child.stdin.on('error', () => {});

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this.appendStderr(chunk);
    });

    let resolveExit!: (info: ExitInfo) => void;
    this.exitPromise = new Promise<ExitInfo>((resolve) => {
      resolveExit = resolve;
    });

    const baseStream = ndJsonStream(nodeToWebWritable(child.stdin), nodeToWebReadable(child.stdout));
    const tapped = tapStream(baseStream, handlers.onRaw);

    const app = client()
      .onNotification('session/update', ({ params }) => {
        handlers.onUpdate(params.sessionId, params.update);
      })
      .onNotification('*', () => {})
      .onRequest('session/request_permission', async ({ params }) => {
        const answer = await handlers.onPermission(params);
        if ('cancelled' in answer) {
          return { outcome: { outcome: 'cancelled' } };
        }
        return { outcome: { outcome: 'selected', optionId: answer.optionId } };
      });

    this.connection = app.connect(tapped);

    const finalizeExit = (code: number | null, signal: string | null): void => {
      if (this.exitInfo !== null) {
        return;
      }
      this.flushStderr();
      const info: ExitInfo = {
        code,
        signal,
        stderrTail: [...this.stderrLines],
      };
      this.exitInfo = info;
      forgetEmptyProcessGroup(child.pid);
      resolveExit(info);
      for (const listener of this.exitListeners) {
        listener({ code: info.code, signal: info.signal, stderrTail: [...info.stderrTail] });
      }
      this.exitListeners.clear();
    };

    child.on('error', (err) => {
      this.appendStderr(err.message);
      this.connection.close(err);
      if (child.pid === undefined) {
        finalizeExit(null, null);
      }
    });

    child.on('close', (code, signal) => {
      finalizeExit(code, signal);
    });
  }

  static async start(spec: LaunchSpec, handlers: ClientHandlers, options: StartOptions = {}): Promise<AcpClient> {
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      shell: false,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (child.pid !== undefined) {
      trackProcessGroup(child.pid);
    }

    const instance = new AcpClient(child, handlers, options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS);
    options.onSpawn?.(instance);
    try {
      await instance.withStartupLimit('initialize', instance.connection.agent.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      }));
      return instance;
    } catch (err) {
      await instance.close();
      throw err;
    }
  }

  async newSession(p: NewSessionParams): Promise<NewSessionResult> {
    const params: NewSessionRequest = {
      cwd: p.cwd,
      mcpServers: [],
      ...(p.systemPrompt !== undefined
        ? {
            systemPrompt: {
              mode: 'append',
              content: [{ type: 'text', text: p.systemPrompt }],
            },
          }
        : {}),
      ...(p.meta !== undefined ? { _meta: p.meta } : {}),
    };
    const res = await this.withStartupLimit('session/new', this.connection.agent.request('session/new', params));
    return {
      sessionId: res.sessionId,
      configOptions: res.configOptions ?? [],
      modes: res.modes ?? null,
    };
  }

  async loadSession(id: string, cwd: string, meta?: Record<string, unknown>, systemPrompt?: string): Promise<NewSessionResult> {
    const params: LoadSessionRequest = {
      sessionId: id,
      cwd,
      mcpServers: [],
      ...(meta !== undefined ? { _meta: meta } : {}),
      ...(systemPrompt !== undefined ? { systemPrompt: { mode: 'append' as const, content: [{ type: 'text' as const, text: systemPrompt }] } } : {}),
    };
    const res = await this.withStartupLimit('session/load', this.connection.agent.request('session/load', params));
    return { sessionId: id, configOptions: res.configOptions ?? [], modes: res.modes ?? null };
  }

  async setConfig(sessionId: string, configId: string, value: string): Promise<unknown[]> {
    const res = await this.connection.agent.request('session/set_config_option', {
      sessionId,
      configId,
      value,
    });
    return res.configOptions ?? [];
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    await this.connection.agent.request('session/set_mode', {
      sessionId,
      modeId,
    });
  }

  async prompt(sessionId: string, content: string | ContentBlock[]): Promise<{ stopReason: string }> {
    const promptBlocks: ContentBlock[] =
      typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    const res = await this.connection.agent.request('session/prompt', {
      sessionId,
      prompt: promptBlocks,
    });
    return { stopReason: res.stopReason };
  }

  async cancel(sessionId: string): Promise<void> {
    await this.connection.agent.notify('session/cancel', { sessionId });
  }

  onExit(cb: (info: ExitInfo) => void): () => void {
    if (this.exitInfo !== null) {
      const snapshot: ExitInfo = {
        code: this.exitInfo.code,
        signal: this.exitInfo.signal,
        stderrTail: [...this.exitInfo.stderrTail],
      };
      queueMicrotask(() => cb(snapshot));
      return () => {};
    }
    this.exitListeners.add(cb);
    return () => {
      this.exitListeners.delete(cb);
    };
  }

  async close(): Promise<void> {
    if (this.closingPromise) {
      return this.closingPromise;
    }
    this.closingPromise = this.performClose();
    return this.closingPromise;
  }

  private async performClose(): Promise<void> {
    this.connection.close();
    const pid = this.child.pid;
    if (this.exitInfo === null) {
      try {
        this.child.stdin.end();
      } catch {
      }
      await Promise.race([this.exitPromise, delay(CLOSE_TERM_MS)]);
    }
    if (pid === undefined) {
      await this.exitPromise;
      return;
    }

    signalProcessGroup(pid, 'SIGTERM');
    const killAt = Date.now() + CLOSE_KILL_MS - CLOSE_TERM_MS;
    while (this.isTreeAlive(pid) && Date.now() < killAt) {
      await delay(GROUP_POLL_MS);
    }
    if (this.isTreeAlive(pid)) {
      signalProcessGroup(pid, 'SIGKILL');
    }
    await this.exitPromise;
    liveProcessGroups.delete(pid);
  }

  private async withStartupLimit<T>(method: string, request: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`The agent did not answer "${method}" within ${formatSeconds(this.startupTimeoutMs)}`));
      }, this.startupTimeoutMs);
    });
    try {
      return await Promise.race([request, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private isTreeAlive(pid: number): boolean {
    return this.exitInfo === null || signalProcessGroup(pid, 0);
  }

  private appendStderr(chunk: string): void {
    const combined = this.stderrRemainder + chunk.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
    const parts = combined.split('\n');
    this.stderrRemainder = parts.pop() ?? '';
    for (const line of parts) {
      if (line.length > 0) {
        this.pushStderrLine(line);
      }
    }
  }

  private flushStderr(): void {
    if (this.stderrRemainder.length > 0) {
      this.pushStderrLine(this.stderrRemainder);
      this.stderrRemainder = '';
    }
  }

  private pushStderrLine(line: string): void {
    this.stderrLines.push(line);
    if (this.stderrLines.length > MAX_STDERR_LINES) {
      this.stderrLines.shift();
    }
  }
}
