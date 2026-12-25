import { useEffect, useMemo, useState } from 'react';
import type { LaunchPreview, ProfileDefaults } from '../../shared/launchPreview.js';
import type { CoordinatorBackend, Team } from '../../shared/types.js';
import { apiFetch, type ApiRequestInit } from '../state/serverAuth.js';

class LaunchRequestError extends Error {
  constructor(message: string, readonly profileBlocked: boolean) {
    super(message);
  }
}

async function fetchResult<T>(url: string, init: ApiRequestInit): Promise<T> {
  const response = await apiFetch(url, init);
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string; code?: number | string; profileBlocked?: boolean } | null;
    const code = body?.code;
    const exit = typeof code === 'number' || typeof code === 'string' ? `ai exited with ${code}. ` : '';
    throw new LaunchRequestError(
      `${exit}${body?.error ?? `The server returned HTTP ${response.status}.`}`, body?.profileBlocked === true,
    );
  }
  return (await response.json()) as T;
}

type Result<T> = { request: { key: string }; value: T | null; error: string | null; profileBlocked?: boolean };

export function useCliProfileNames(repo: string) {
  const key = repo ? new URLSearchParams({ repo }).toString() : '';
  const request = useMemo(() => ({ key }), [key]);
  const [result, setResult] = useState<Result<string[]> | null>(null);
  useEffect(() => {
    if (!request.key) return;
    const controller = new AbortController();
    void fetchResult<{ names: string[] }>(`/api/cli/profile-names?${request.key}`, { signal: controller.signal })
      .then(({ names }) => {
        if (!Array.isArray(names) || !names.every((name) => typeof name === 'string')) {
          throw new Error('The launcher returned an invalid profile list.');
        }
        if (!controller.signal.aborted) setResult({ request, value: names, error: null });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setResult({ request, value: null, error: error instanceof Error ? error.message : String(error) });
      });
    return () => controller.abort();
  }, [request]);
  const current = result?.request === request ? result : null;
  return { names: current?.value ?? [], error: current?.error ?? null, pending: Boolean(key && !current) };
}

export function useProfileDefaults(repo: string, profile: string, coordinator: CoordinatorBackend | undefined, revision = 0) {
  const params = new URLSearchParams({ repo, ...(profile ? { profile } : {}), ...(coordinator ? { coordinator } : {}) });
  const key = repo ? params.toString() : '';
  const request = useMemo(() => ({ key, revision }), [key, revision]);
  const [result, setResult] = useState<Result<ProfileDefaults> | null>(null);
  useEffect(() => {
    if (!request.key) {
      return;
    }
    const controller = new AbortController();
    void fetchResult<ProfileDefaults>(`/api/cli/profiles?${request.key}`, { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) setResult({ request, value, error: null });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setResult({
          request,
          value: null,
          error: error instanceof Error ? error.message : String(error),
          profileBlocked: error instanceof LaunchRequestError && error.profileBlocked,
        });
      });
    return () => controller.abort();
  }, [request]);

  const current = result?.request === request ? result : null;
  return {
    defaults: current?.value ?? null,
    error: current?.error ?? null,
    blocked: current?.profileBlocked ?? false,
    pending: Boolean(key && !current),
  };
}

export function useLaunchPreview(repo: string, profile: string, team: Team | null) {
  const key = repo && team?.implementers.length ? JSON.stringify({ repo, team, ...(profile ? { profile } : {}) }) : '';
  const request = useMemo(() => ({ key }), [key]);
  const [result, setResult] = useState<Result<LaunchPreview> | null>(null);
  useEffect(() => {
    if (!request.key) {
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void fetchResult<LaunchPreview>('/api/cli/launch-preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: request.key,
        signal: controller.signal,
      })
        .then((value) => {
          if (!controller.signal.aborted) setResult({ request, value, error: null });
        })
        .catch((error: unknown) => {
          if (!controller.signal.aborted) setResult({ request, value: null, error: error instanceof Error ? error.message : String(error) });
        });
    }, 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [request]);

  const current = result?.request === request ? result : null;
  return { preview: current?.value ?? null, error: current?.error ?? null, pending: Boolean(key && !current) };
}
