import { useEffect, useId, useState } from 'react';
import type { CliBackendCheck, CliSetupCheck } from '../../shared/cliSetup.js';
import { BACKENDS, type Backend, type RepoInfo, type Team } from '../../shared/types.js';
import { isSettingsSaveError, useAppStore } from '../state/store.js';
import { CommandHint } from './CommandHint.js';
import { BACKEND_LABELS } from './subscriptionList.js';
import { apiFetch } from '../state/serverAuth.js';

const BUTTON_CLASS = 'shrink-0 rounded-[8px] border border-line2 bg-panel2 px-3 py-1.5 text-[12px] font-medium text-text hover:border-accent disabled:cursor-not-allowed disabled:opacity-50';
const REPO_GUIDANCE = 'Add a Git repository under an allowed root to check your setup.';

type CheckState = { kind: 'checking' } | { kind: 'result'; value: CliSetupCheck } | { kind: 'error'; error: string };

export async function requestSetupCheck(url: string, body: { repo?: string; team?: Team | null }): Promise<CliSetupCheck> {
  const response = await apiFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const result = (await response.json().catch(() => null)) as { error?: string; code?: number | string } | null;
    const message = result?.error ?? `Setup check failed (HTTP ${response.status}).`;
    const reason = typeof result?.code === 'number' ? `exit ${result.code}` : result?.code;
    throw new Error(reason ? `Setup check failed (${reason}). ${message}` : message);
  }
  return (await response.json()) as CliSetupCheck;
}

function backendLabel({ backend, accountName, subscriptionId }: CliBackendCheck): string {
  const provider = (BACKENDS as readonly string[]).includes(backend) ? BACKEND_LABELS[backend as Backend] : backend;
  const account = accountName || subscriptionId;
  if (!account) return provider;
  return account.startsWith(provider + ' · ') ? account : provider + ' · ' + account;
}

function CheckLines({ lines }: { lines: string[] }) {
  return lines.length > 0 && (
    <ul className="m-0 list-none space-y-0.5 break-words p-0">
      {lines.map((line, index) => <li key={`${index}:${line}`}>{line}</li>)}
    </ul>
  );
}

export function SetupCheckResult({ result, compact = false }: { result: CliSetupCheck; compact?: boolean }) {
  const repository = <CheckLines lines={[...result.repository, ...result.routes]} />;
  return (
    <div className="space-y-2 text-[12px] text-muted">
      <p className={result.exitCode === 0 ? 'text-ok' : 'text-err'}>
        {result.exitCode === 0 ? 'Setup check passed.' : `Setup check found issues (exit ${result.exitCode}).`}
      </p>
      {result.backends.length > 0 && (
        <ul aria-label="Backend readiness" className="m-0 list-none divide-y divide-line rounded-[8px] border border-line p-0">
          {result.backends.map((backend, index) => (
            <li key={backend.backend + ':' + (backend.subscriptionId ?? index)} className="space-y-1 px-3 py-2">
              <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                <span className="font-medium text-text">{backendLabel(backend)}</span>
                <span className={backend.ready ? 'text-ok' : 'text-err'}>{backend.ready ? 'Ready' : 'Not ready'}</span>
              </div>
              {backend.readiness && <p>{backend.readiness}</p>}
              {backend.transport && <p>{backend.transport}</p>}
              <CheckLines lines={backend.diagnostics} />
              {backend.fixes.map((fix, fixIndex) => {
                if (!fix.startsWith('run: ')) {
                  return <p key={`${fixIndex}:${fix}`} className="break-words text-text">Fix: {fix}</p>;
                }
                return fix.slice('run: '.length).split(', then: ').map((command, step) => (
                  <CommandHint
                    key={`${fixIndex}:${step}:${command}`}
                    command={command}
                    copyLabel={`Copy setup command for ${backendLabel(backend)}`}
                  />
                ));
              })}
            </li>
          ))}
        </ul>
      )}
      {compact && result.repository.length > 0 ? (
        <details>
          <summary className="cursor-pointer">Repository details</summary>
          {repository}
        </details>
      ) : repository}
      <CheckLines lines={result.stderr} />
    </div>
  );
}

function CheckAction({ repo, team, onResult }: { repo: string; team?: Team | null; onResult?: () => void }) {
  const [state, setState] = useState<CheckState | null>(null);
  const run = async (): Promise<void> => {
    setState({ kind: 'checking' });
    try {
      const value = await requestSetupCheck('/api/cli/setup/check', { repo, team });
      setState({ kind: 'result', value });
      onResult?.();
    } catch (error) {
      setState({ kind: 'error', error: error instanceof Error ? error.message : 'Setup check failed.' });
    }
  };
  return (
    <div className="space-y-2.5">
      <button type="button" className={BUTTON_CLASS} disabled={!repo || state?.kind === 'checking'} onClick={() => void run()}>
        {state?.kind === 'checking' ? 'Checking…' : 'Run check'}
      </button>
      {state?.kind === 'error' && <p role="alert" className="text-[12px] text-err">{state.error}</p>}
      {state?.kind === 'result' && <div role="status"><SetupCheckResult result={state.value} /></div>}
    </div>
  );
}

export function SetupCheck({ refreshKey = 0 }: { refreshKey?: number } = {}) {
  const lastRepo = useAppStore((state) => state.settings?.lastRepo);
  const active = useAppStore((state) => state.activeSessionId ? state.sessions[state.activeSessionId] : undefined);
  const [repos, setRepos] = useState<RepoInfo[] | null>(null);
  const [repoError, setRepoError] = useState(false);
  const [selection, setSelection] = useState('');
  const selectorId = useId();

  useEffect(() => {
    const controller = new AbortController();
    void apiFetch('/api/repos', { cache: 'no-store', signal: controller.signal }).then(async (response) => {
      if (!response.ok) throw new Error('Could not load repositories.');
      const loaded: unknown = await response.json();
      if (!Array.isArray(loaded)) throw new Error('Could not load repositories.');
      if (!controller.signal.aborted) {
        setRepoError(false);
        setRepos((loaded as RepoInfo[]).filter((entry) => entry.isGitRepo !== false));
      }
    }).catch(() => {
      if (!controller.signal.aborted) setRepoError(true);
    });
    return () => controller.abort();
  }, [refreshKey]);

  const repo = [selection, active?.repo, lastRepo].find((path) => repos?.some((entry) => entry.path === path))
    ?? repos?.[0]?.path ?? '';
  const team = repo === active?.repo ? active.team : undefined;

  return (
    <section className="space-y-2.5">
      <h2 className="text-[11px] font-normal uppercase tracking-[0.06em] text-dim">Check setup</h2>
      <div className="space-y-3 rounded-[12px] border border-line bg-panel px-4 py-3">
        {repoError ? <p role="alert" className="text-[12px] text-err">Could not load repositories.</p> :
          repos === null ? <p className="text-[12px] text-muted">Loading repositories…</p> :
          repos.length === 0 ? <p className="text-[12px] text-muted">{REPO_GUIDANCE}</p> : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <label htmlFor={selectorId} className="text-[12px] text-muted">Repository</label>
                <select
                  className="min-w-0 max-w-full rounded-[8px] border border-line2 bg-panel2 px-2 py-1 text-[12px] text-text"
                  id={selectorId}
                  value={repo}
                  onChange={(event) => setSelection(event.target.value)}
                >
                  {repos.map((entry) => <option key={entry.path} value={entry.path}>{entry.path}</option>)}
                </select>
              </div>
              <CheckAction key={JSON.stringify([repo, team])} repo={repo} team={team} />
            </>
          )}
      </div>
    </section>
  );
}

interface FirstRunSetupCheckProps {
  repo: string;
  hasRepos: boolean;
  reposLoading: boolean;
  team: Team | null;
}

export function FirstRunSetupCheck({ repo, hasRepos, reposLoading, team }: FirstRunSetupCheckProps) {
  const settings = useAppStore((state) => state.settings);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const [hidden, setHidden] = useState(false);
  const [firstLaunch, setFirstLaunch] = useState(false);
  const [hasResult, setHasResult] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const acknowledged = settings?.setupCheckAcknowledged === true;
  const shown = settings !== null && !hidden && !reposLoading && (hasResult || (!acknowledged && (firstLaunch || !hasRepos)));

  useEffect(() => {
    if (acknowledged || hidden || reposLoading || !hasRepos) return;
    const controller = new AbortController();
    void apiFetch('/api/cli/setup', { signal: controller.signal }).then(async (response) => {
      if (!response.ok) return;
      const body = (await response.json()) as { firstLaunch?: boolean };
      if (!controller.signal.aborted) setFirstLaunch(body.firstLaunch === true);
    }).catch(() => undefined);
    return () => controller.abort();
  }, [acknowledged, hasRepos, hidden, reposLoading]);

  const acknowledge = async (): Promise<boolean> => {
    if (acknowledged) return true;
    setSaving(true);
    setSaveError(null);
    const result = await updateSettings({ setupCheckAcknowledged: true });
    setSaving(false);
    if (isSettingsSaveError(result)) {
      setSaveError(result.error);
      return false;
    }
    return true;
  };

  const dismiss = async (): Promise<void> => {
    if (await acknowledge()) setHidden(true);
  };

  const keepResult = (): void => {
    setHasResult(true);
    void acknowledge();
  };

  if (!shown) return null;
  return (
    <section aria-label="First-run setup check" className="space-y-2.5 rounded-[12px] border border-line bg-panel px-4 py-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-[13.5px] font-medium text-text">Check setup</h2>
        <button type="button" onClick={() => void dismiss()} disabled={saving} className="text-[12px] text-muted hover:text-text disabled:opacity-50">Dismiss</button>
      </div>
      {hasRepos ? (
        <>
          <p className="text-[12px] text-muted">Check repository requirements and implementer readiness before starting.</p>
          <CheckAction key={JSON.stringify([repo, team])} repo={repo} team={team} onResult={keepResult} />
        </>
      ) : <p className="text-[12px] text-muted">Run a setup check after adding a repository.</p>}
      {saveError && <p role="alert" className="text-[12px] text-err">{saveError}</p>}
    </section>
  );
}
