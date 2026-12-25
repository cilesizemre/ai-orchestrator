import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppBanners, SESSION_EXPIRED_TEXT } from '../../web/layout/AppBanners.js';
import { useAppStore } from '../../web/state/store.js';
import { WsClient, type ConnectionState } from '../../web/state/wsClient.js';
import { TEST_AUTH_TOKEN } from './authTokenSetup.js';

class FakeSocket extends EventTarget {
  static readonly OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = 0;

  constructor(readonly url: string, readonly protocols?: string[]) {
    super();
    FakeSocket.instances.push(this);
  }

  send(): void {}

  close(): void {}

  open(): void {
    this.readyState = FakeSocket.OPEN;
    this.dispatchEvent(new Event('open'));
  }

  serverClose(code: number): void {
    this.readyState = 3;
    const event = new Event('close') as Event & { code: number };
    Object.defineProperty(event, 'code', { value: code });
    this.dispatchEvent(event);
  }
}

function latestSocket(): FakeSocket {
  const socket = FakeSocket.instances.at(-1);
  if (!socket) {
    throw new Error('No socket was opened');
  }
  return socket;
}

describe('WsClient reconnects', () => {
  let client: WsClient;
  let states: ConnectionState[];

  beforeEach(() => {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"ok":true}', { status: 200 })));
    client = new WsClient();
    states = [];
    client.onState((state) => states.push(state));
  });

  afterEach(() => {
    client.disconnect();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('reports a command as queued until the socket opens and sends it', () => {
    client.connect();
    const requestId = client.send({ type: 'session.open', sessionId: 's-1' });
    expect(client.isQueued(requestId)).toBe(true);
    latestSocket().open();
    expect(client.isQueued(requestId)).toBe(false);
  });

  it('sends the token as a WebSocket subprotocol', () => {
    client.connect();
    expect(latestSocket().protocols).toEqual(['ai-orchestrator', `ai-orchestrator.token.${TEST_AUTH_TOKEN}`]);
  });

  it('stops retrying and reports expired when the server rejects the token', async () => {
    const fetchMock = vi.fn(async () => new Response('{"error":"unauthorized"}', { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    client.connect();
    latestSocket().serverClose(1006);
    await vi.waitFor(() => expect(client.getState()).toBe('expired'));
    expect(fetchMock).toHaveBeenCalledWith('/api/health', { headers: { Authorization: `Bearer ${TEST_AUTH_TOKEN}` } });
    vi.advanceTimersByTime(120_000);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(states).toEqual(['connecting', 'disconnected', 'expired']);
  });

  it('keeps retrying when the server cannot be reached', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    vi.stubGlobal('fetch', fetchMock);
    client.connect();
    latestSocket().serverClose(1006);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.instances).toHaveLength(2);
    expect(client.getState()).toBe('connecting');
  });

  it('backs off from 1 s, doubling up to 30 s, and resets after a successful open', () => {
    client.connect();
    const delays: number[] = [];
    for (let attempt = 0; attempt < 7; attempt += 1) {
      const before = FakeSocket.instances.length;
      latestSocket().serverClose(1006);
      let waited = 0;
      while (FakeSocket.instances.length === before) {
        vi.advanceTimersByTime(500);
        waited += 500;
      }
      delays.push(waited);
    }
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);

    latestSocket().open();
    expect(client.getState()).toBe('connected');
    const before = FakeSocket.instances.length;
    latestSocket().serverClose(1006);
    vi.advanceTimersByTime(999);
    expect(FakeSocket.instances).toHaveLength(before);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(before + 1);
  });
});

describe('AppBanners', () => {
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    useAppStore.setState({ connection: 'connecting', settingsBackupPath: null, lastError: null });
  });

  it('shows an error that belongs to no session until it is dismissed', () => {
    useAppStore.setState({ lastError: 'Could not mark the session done' });
    render(<AppBanners />);
    expect(screen.getByTestId('app-error-banner').textContent).toContain('Could not mark the session done');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('app-error-banner')).toBeNull();
  });

  it('tells the user how to recover when the session expired', () => {
    useAppStore.setState({ connection: 'expired' });
    render(<AppBanners />);
    expect(screen.getByTestId('session-expired-banner').textContent).toBe(SESSION_EXPIRED_TEXT);
  });

  it('names the moved settings file and stays dismissed for that file', async () => {
    const backup = '/data/settings.json.bad-123';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ theme: 'dark', corruptSettingsBackup: backup }))),
    );
    try {
      await act(async () => {
        await useAppStore.getState().loadSettings();
      });
      expect(useAppStore.getState().settings).toEqual({ theme: 'dark' });
      render(<AppBanners />);
      expect(screen.getByTestId('settings-backup-banner').textContent).toContain(backup);

      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
      expect(screen.queryByTestId('settings-backup-banner')).toBeNull();

      await act(async () => {
        await useAppStore.getState().loadSettings();
      });
      expect(screen.queryByTestId('settings-backup-banner')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
