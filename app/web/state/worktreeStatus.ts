import { useEffect, useState } from 'react';
import type { WorktreeStatus } from '../../shared/types.js';
import { apiFetch } from './serverAuth.js';

const REFRESH_MS = 5_000;
const REQUEST_TIMEOUT_MS = 10_000;

export async function requestWorktreeStatus(sessionId: string, signal?: AbortSignal): Promise<WorktreeStatus> {
  const response = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/worktree-status`, {
    cache: 'no-store',
    signal,
  });
  if (!response.ok) throw new Error('Could not load worktree status');
  return (await response.json()) as WorktreeStatus;
}

export function useWorktreeStatus(sessionId: string | null, stageRevision: string): WorktreeStatus | null {
  const [snapshot, setSnapshot] = useState<{
    sessionId: string;
    stageRevision: string;
    status: WorktreeStatus;
  } | null>(null);

  useEffect(() => {
    setSnapshot(null);
    if (!sessionId) return;
    const id = sessionId;

    let disposed = false;
    let timer: number | undefined;
    let pending: AbortController | undefined;

    async function refresh() {
      window.clearTimeout(timer);
      if (disposed || document.hidden || pending) return;

      const request = new AbortController();
      pending = request;
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
      const status = await requestWorktreeStatus(id, signal).catch(() => null);
      pending = undefined;
      if (disposed || document.hidden) return;

      if (!request.signal.aborted) {
        setSnapshot(status ? { sessionId: id, stageRevision, status } : null);
      }
      timer = window.setTimeout(refresh, request.signal.aborted ? 0 : REFRESH_MS);
    }

    function onVisibilityChange() {
      if (!document.hidden) {
        void refresh();
        return;
      }
      window.clearTimeout(timer);
      pending?.abort();
      setSnapshot(null);
    }

    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', onVisibilityChange);
    void refresh();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      pending?.abort();
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [sessionId, stageRevision]);

  return snapshot && snapshot.sessionId === sessionId && snapshot.stageRevision === stageRevision
    ? snapshot.status
    : null;
}
