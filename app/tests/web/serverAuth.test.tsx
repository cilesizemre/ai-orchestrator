import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Root } from '../../web/Root.js';
import {
  apiFetch,
  AUTH_TOKEN_STORAGE_KEY,
  loadAuthToken,
  MISSING_TOKEN_TEXT,
  reloadOnNewLaunchToken,
  setAuthToken,
} from '../../web/state/serverAuth.js';

const LAUNCH_TOKEN = 'a1b2c3d4';

beforeEach(() => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  setAuthToken(null);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('loadAuthToken', () => {
  it('reads the token from the launch fragment, removes it from the address bar and keeps it for reloads', () => {
    const replaceState = vi.spyOn(window.history, 'replaceState');
    window.location.hash = `#token=${LAUNCH_TOKEN}`;

    expect(loadAuthToken()).toBe(LAUNCH_TOKEN);

    expect(replaceState).toHaveBeenCalledWith(null, '', '/');
    expect(window.location.hash).toBe('');
    expect(window.location.href).not.toContain(LAUNCH_TOKEN);
    expect(window.sessionStorage.getItem(AUTH_TOKEN_STORAGE_KEY)).toBe(LAUNCH_TOKEN);
  });

  it('uses the stored token after a reload without a fragment', () => {
    window.sessionStorage.setItem(AUTH_TOKEN_STORAGE_KEY, LAUNCH_TOKEN);

    expect(loadAuthToken()).toBe(LAUNCH_TOKEN);
  });

  it('leaves a route fragment alone and reports a missing token', () => {
    window.location.hash = '#/session/s1';

    expect(loadAuthToken()).toBeNull();
    expect(window.location.hash).toBe('#/session/s1');
  });

  it('stores a launch token pasted into an open tab and reloads the page', () => {
    const reload = vi.fn();
    const stop = reloadOnNewLaunchToken(reload);
    try {
      window.location.hash = `#token=${LAUNCH_TOKEN}`;
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    } finally {
      stop();
    }

    expect(reload).toHaveBeenCalled();
    expect(window.location.hash).toBe('');
    expect(window.sessionStorage.getItem(AUTH_TOKEN_STORAGE_KEY)).toBe(LAUNCH_TOKEN);
  });
});

describe('apiFetch', () => {
  it('adds the bearer token to every request and keeps the caller headers', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    setAuthToken(LAUNCH_TOKEN);

    await apiFetch('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{}' });

    expect(fetchMock).toHaveBeenCalledWith('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${LAUNCH_TOKEN}` },
      body: '{}',
    });
  });

  it('rejects without calling the server when the page has no token', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(apiFetch('/api/settings')).rejects.toThrow(MISSING_TOKEN_TEXT);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('Root', () => {
  it('shows how to reopen the app and makes no request when the page has no token', () => {
    const fetchMock = vi.fn();
    const socketMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('WebSocket', socketMock);

    render(<Root hasToken={false} />);

    expect(screen.getByTestId('missing-token-screen').textContent).toBe(MISSING_TOKEN_TEXT);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(socketMock).not.toHaveBeenCalled();
  });
});
