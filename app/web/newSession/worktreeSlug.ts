import { useEffect, useState } from 'react';
import type { WorktreeSlugPreview } from '../../shared/repoSetup.js';
import { isValidWorktreeSlug } from '../../shared/slug.js';
import { apiFetch } from '../state/serverAuth.js';

export function useWorktreeSlugPreview(repo: string, slug: string, revision: number): WorktreeSlugPreview | null {
  const key = JSON.stringify([repo, slug, revision]);
  const [result, setResult] = useState<{ key: string; preview: WorktreeSlugPreview } | null>(null);

  useEffect(() => {
    if (!repo || !isValidWorktreeSlug(slug)) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const query = new URLSearchParams({ repo, slug });
      void apiFetch(`/api/repos/worktree-slug?${query}`, { signal: controller.signal, cache: 'no-store' })
        .then(async (response) => {
          if (!response.ok) return;
          const preview = await response.json() as WorktreeSlugPreview;
          if (typeof preview.path !== 'string' || (preview.suggestion !== null && typeof preview.suggestion !== 'string')) return;
          if (!controller.signal.aborted) setResult({ key, preview });
        })
        .catch(() => {});
    }, 180);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [key, repo, slug]);

  return result?.key === key ? result.preview : null;
}
