import { useEffect, useState } from 'react';
import type { RepoFolderSelection, RepoSetup } from '../../shared/repoSetup.js';
import type { RepoInfo } from '../../shared/types.js';
import { apiFetch } from '../state/serverAuth.js';

const BUTTON_CLASS = 'rounded-[8px] border border-line2 bg-panel2 px-3 py-1.5 text-[12px] font-medium text-text hover:border-accent disabled:opacity-50';

export function RepositoryOnboarding({ onRepositories }: { onRepositories: (repos: RepoInfo[], addedFolder?: string) => void }) {
  const [setup, setSetup] = useState<RepoSetup | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void apiFetch('/api/repos/setup', { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const info = await response.json() as RepoSetup;
        if (!controller.signal.aborted) setSetup(info);
      })
      .catch(() => {
        if (!controller.signal.aborted) setProblem('Could not read the workspace roots settings.');
      });
    return () => controller.abort();
  }, []);

  const update = async (choose: boolean): Promise<void> => {
    setBusy(true);
    setProblem(null);
    setNotice(null);
    try {
      if (choose) {
        const response = await apiFetch('/api/repos/choose-folder', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
        });
        if (!response.ok) {
          const body = await response.json().catch(() => null) as { error?: string } | null;
          throw new Error(body?.error ?? 'Could not add the workspace folder.');
        }
        const selection = await response.json() as RepoFolderSelection;
        if ('repos' in selection) {
          onRepositories(selection.repos, selection.folder);
          if (selection.repos.length === 0) setNotice('Folder allowed. No Git repositories were found inside it.');
        }
      } else {
        const response = await apiFetch('/api/repos', { cache: 'no-store' });
        if (!response.ok) throw new Error('Could not refresh repositories.');
        const repos = await response.json() as RepoInfo[];
        onRepositories(repos);
        if (repos.length === 0) setNotice('No Git repositories were found under the allowed folders.');
      }
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'Could not load repositories.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="Repository setup" className="w-full space-y-2 rounded-[10px] border border-line bg-panel px-3.5 py-2.5 text-[12.5px] text-muted">
      <h2 className="text-[13.5px] font-medium text-text">No repositories found</h2>
      <p>Implementers can only run in repositories under folders you allow.</p>
      {setup && (
        <p className="break-words">
          To add folders by hand, enter one absolute folder path per line in{' '}
          <code className="font-mono text-text">{setup.rootsFile}</code>.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {setup?.canChooseFolder && (
          <button type="button" disabled={busy} className={BUTTON_CLASS} onClick={() => void update(true)}>Choose a folder…</button>
        )}
        <button type="button" disabled={busy} className={BUTTON_CLASS} onClick={() => void update(false)}>Refresh repositories</button>
      </div>
      {notice && <p role="status">{notice}</p>}
      {problem && <p role="alert" className="text-err">{problem}</p>}
    </section>
  );
}
