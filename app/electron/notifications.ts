import type { NotificationWhen } from '../shared/types.js';

export interface NotificationPolicyInput {
  when: NotificationWhen;
  sessionId?: string;
  bypassFocusCheck?: boolean;
}

export interface FocusedWindowInfo {
  focused: boolean;
  url: string;
}

// Match session route hashes (#/session/<encoded-id>).
const SESSION_HASH_RE = /^#\/session\/([^/?#]+)$/;

export function extractSessionIdFromUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const match = SESSION_HASH_RE.exec(parsed.hash);
  if (!match || !match[1]) {
    return null;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export function shouldShowNotification(
  payload: NotificationPolicyInput,
  windows: readonly FocusedWindowInfo[],
): boolean {
  if (payload.bypassFocusCheck || payload.when === 'always') {
    return true;
  }
  const focusedWindows = windows.filter((win) => win.focused);
  if (focusedWindows.length === 0) {
    return true;
  }
  if (payload.when === 'unfocused') {
    return false;
  }
  if (!payload.sessionId) {
    return true;
  }
  return !focusedWindows.some((win) => extractSessionIdFromUrl(win.url) === payload.sessionId);
}
