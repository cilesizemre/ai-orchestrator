import { webSocketProtocols } from '../../shared/wsAuth.js';

export const AUTH_TOKEN_STORAGE_KEY = 'ai-orchestrator.token';
export const MISSING_TOKEN_TEXT = 'This page has no access token. Run ai-orchestrator again to open the app.';

export type ApiRequestInit = Omit<RequestInit, 'headers'> & { headers?: Record<string, string> };

let currentToken: string | null = null;

export function setAuthToken(token: string | null): void {
  currentToken = token;
}

function requireAuthToken(): string {
  if (currentToken === null) {
    throw new Error(MISSING_TOKEN_TEXT);
  }
  return currentToken;
}

function fragmentToken(hash: string): string | null {
  const fragment = hash.startsWith('#') ? hash.slice(1) : hash;
  return new URLSearchParams(fragment).get('token') || null;
}

export function loadAuthToken(): string | null {
  const launchToken = fragmentToken(window.location.hash);
  if (launchToken) {
    window.sessionStorage.setItem(AUTH_TOKEN_STORAGE_KEY, launchToken);
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
  }
  setAuthToken(launchToken ?? window.sessionStorage.getItem(AUTH_TOKEN_STORAGE_KEY));
  return currentToken;
}

export function reloadOnNewLaunchToken(reload: () => void = () => window.location.reload()): () => void {
  const onHashChange = (): void => {
    if (fragmentToken(window.location.hash)) {
      loadAuthToken();
      reload();
    }
  };
  window.addEventListener('hashchange', onHashChange);
  return () => window.removeEventListener('hashchange', onHashChange);
}

export async function apiFetch(url: string, init: ApiRequestInit = {}): Promise<Response> {
  const token = requireAuthToken();
  return fetch(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } });
}

export function serverWebSocketProtocols(): string[] {
  return webSocketProtocols(requireAuthToken());
}
