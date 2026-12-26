import { sessionAttachmentPath, STORED_ATTACHMENT_NAME_RE } from '../../shared/attachmentPaths.js';
import { apiFetch } from '../state/serverAuth.js';

// Match ASCII control characters and DEL.
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export interface OpenChatLinkResult {
  ok: boolean;
  error?: string;
}

export function isFileHref(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return (
      parsed.protocol === 'file:' &&
      (parsed.hostname === '' || parsed.hostname.toLowerCase() === 'localhost')
    );
  } catch {
    return false;
  }
}

export function transformMarkdownUrl(url: string, key = 'href'): string {
  const trimmed = url.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) {
    return '';
  }

  const colon = trimmed.indexOf(':');
  const slash = trimmed.indexOf('/');
  const questionMark = trimmed.indexOf('?');
  const numberSign = trimmed.indexOf('#');

  const hasScheme =
    colon !== -1 &&
    (slash === -1 || colon < slash) &&
    (questionMark === -1 || colon < questionMark) &&
    (numberSign === -1 || colon < numberSign);

  if (!hasScheme) {
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:') {
      return trimmed;
    }
    if (parsed.protocol === 'file:') {
      if (
        key === 'href' &&
        (parsed.hostname === '' || parsed.hostname.toLowerCase() === 'localhost')
      ) {
        return trimmed;
      }
      return '';
    }
    return '';
  } catch {
    return '';
  }
}

function parseAppOriginUrl(url: string): URL | null {
  if (typeof window === 'undefined' || !url.trim()) {
    return null;
  }
  try {
    const target = new URL(url, window.location.href);
    return target.origin !== 'null' && target.origin === window.location.origin ? target : null;
  } catch {
    return null;
  }
}

export function sessionAttachmentHref(url: string, sessionId: string | undefined): string | null {
  const target = parseAppOriginUrl(url);
  if (!sessionId || !target || target.search) {
    return null;
  }
  const prefix = sessionAttachmentPath(sessionId, '');
  if (!target.pathname.startsWith(prefix) || !STORED_ATTACHMENT_NAME_RE.test(target.pathname.slice(prefix.length))) {
    return null;
  }
  return `${target.origin}${target.pathname}`;
}

export function shouldInterceptLinkClick(href: string): boolean {
  return isFileHref(href) || (typeof window !== 'undefined' && Boolean(window.aiOrchestrator?.openLink));
}

export async function openChatLink(href: string): Promise<OpenChatLinkResult> {
  const safeHref = transformMarkdownUrl(href, 'href');
  if (!safeHref) {
    return { ok: false, error: 'Blocked unsupported link' };
  }

  if (typeof window !== 'undefined' && window.aiOrchestrator?.openLink) {
    try {
      return await window.aiOrchestrator.openLink(safeHref);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Failed to open link' };
    }
  }

  if (isFileHref(safeHref)) {
    try {
      const res = await apiFetch('/api/open-file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: safeHref }),
      });
      if (res.ok) {
        return { ok: true };
      }
      let error = 'Failed to open file';
      try {
        const body = (await res.json()) as { error?: unknown };
        if (body && typeof body.error === 'string' && body.error) {
          error = body.error;
        }
      } catch {
      }
      return { ok: false, error };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Failed to open file' };
    }
  }

  return { ok: true };
}
