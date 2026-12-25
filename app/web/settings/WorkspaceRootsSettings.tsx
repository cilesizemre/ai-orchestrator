import { useEffect, useState } from 'react';
import type { RepoFolderSelection, RepoRootsUpdate, RepoSetup } from '../../shared/repoSetup.js';
import { apiFetch } from '../state/serverAuth.js';

const BUTTON_CLASS = 'shrink-0 rounded-[8px] border border-line2 bg-panel2 px-3 py-1.5 text-[12px] font-medium text-text hover:border-accent disabled:cursor-not-allowed disabled:opacity-50';
const REMOVE_BUTTON_CLASS = 'shrink-0 rounded-[7px] border border-line2 bg-panel2 px-2 py-1 text-[12px] font-medium text-muted hover:border-accent hover:text-text disabled:cursor-not-allowed disabled:opacity-50';
const LOAD_ERROR = 'Could not load the workspace folders.';

async function fetchSetup(signal?: AbortSignal): Promise<RepoSetup> {
  const response = await apiFetch('/api/repos/setup', { cache: 'no-store', signal });
  if (!response.ok) {
    throw new Error(LOAD_ERROR);
  }
  const data = (await response.json().catch(() => null)) as RepoSetup | null;
  if (!data || typeof data.rootsFile !== 'string' || typeof data.canChooseFolder !== 'boolean' || !Array.isArray(data.roots)) {
    throw new Error(LOAD_ERROR);
  }
  return data;
}

export function WorkspaceRootsSettings({ onRootsChange }: { onRootsChange?: () => void }) {
  const [setup, setSetup] = useState<RepoSetup | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void fetchSetup(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) {
          setSetup(data);
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          return;
        }
        setError(LOAD_ERROR);
      });
    return () => controller.abort();
  }, []);

  const addFolder = async (): Promise<void> => {
    if (busy) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const response = await apiFetch('/api/repos/choose-folder', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? 'Could not add the workspace folder.');
      }
      const selection = (await response.json()) as RepoFolderSelection;
      if ('repos' in selection) {
        const nextRoots = selection.roots;
        if (Array.isArray(nextRoots)) {
          setSetup((current) => current ? { ...current, roots: nextRoots } : current);
        } else {
          setSetup(await fetchSetup());
        }
        onRootsChange?.();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not add the workspace folder.');
    } finally {
      setBusy(false);
    }
  };

  const removeFolder = async (folder: string): Promise<void> => {
    if (busy) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const response = await apiFetch('/api/repos/roots', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folder }),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? 'Could not remove the workspace folder.');
      }
      const update = (await response.json()) as RepoRootsUpdate;
      setSetup((current) => current ? { ...current, roots: update.roots } : current);
      onRootsChange?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove the workspace folder.');
    } finally {
      setBusy(false);
    }
  };

  const roots = setup?.roots ?? [];

  return (
    <section aria-label="Workspace folders" className="space-y-2.5">
      <h2 className="text-[11px] font-normal uppercase tracking-[0.06em] text-dim">Workspace folders</h2>
      <div className="space-y-3 rounded-[12px] border border-line bg-panel px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-[13.5px] font-medium text-text">Allowed folders</div>
            <div className="text-[12px] text-muted">Sessions can run and discover Git repositories inside these folders.</div>
          </div>
          {setup?.canChooseFolder && (
            <button type="button" disabled={busy} onClick={() => void addFolder()} className={BUTTON_CLASS}>
              Add folder…
            </button>
          )}
        </div>
        {setup === null && error === null && <p className="text-[12px] text-muted">Loading workspace folders…</p>}
        {setup !== null && roots.length === 0 && <p className="text-[12px] text-muted">No allowed workspace folders yet.</p>}
        {setup !== null && roots.length > 0 && (
          <ul className="m-0 list-none space-y-1.5 p-0">
            {roots.map((folder) => (
              <li key={folder} className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 break-all font-mono text-[12px] text-text">{folder}</span>
                <button
                  type="button"
                  aria-label={`Remove ${folder}`}
                  disabled={busy}
                  onClick={() => void removeFolder(folder)}
                  className={REMOVE_BUTTON_CLASS}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
        {setup?.rootsFile && (
          <p className="break-words text-[12px] text-muted">
            Stored in <code className="font-mono text-text">{setup.rootsFile}</code>.{!setup.canChooseFolder ? ' Add one absolute folder path per line to allow additional folders.' : ''}
          </p>
        )}
        {error && <p role="alert" className="text-[12px] text-err">{error}</p>}
      </div>
    </section>
  );
}
