import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import {
  isPruneDays,
  type PruneOutput,
  type PrunePreview,
  type RepoLock,
  type RepoStage,
  type RepoStageStatus,
  type RepoStagesResponse,
  type RepoStatusResponse,
} from '../../shared/repoStages.js';
import type { RepoInfo } from '../../shared/types.js';
import { copyText } from '../chat/clipboard.js';
import { useDialogEscapeLayer } from '../layout/escapeStack.js';
import { useAppStore } from '../state/store.js';
import { apiFetch } from '../state/serverAuth.js';

const BUTTON = 'rounded-[8px] border border-line2 bg-panel2 px-2.5 py-1 text-[12px] text-muted hover:text-text disabled:opacity-50';
const FIELD = 'rounded-[8px] border border-line2 bg-panel2 px-2.5 py-1.5 text-[13px] text-text';
const CELL = 'px-2.5 py-2 align-top';

type CliError = { error?: string; code?: number | string };
type PruneResponse = Partial<PruneOutput & PrunePreview> & CliError & { preview?: PrunePreview };

function errorText(data: CliError, fallback: string): string {
  const message = data.error ?? fallback;
  return data.code === undefined ? message : `Exit ${data.code}\n${message}`;
}

async function readJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await apiFetch(url, { signal });
  const data = await response.json() as T & CliError;
  if (!response.ok) throw new Error(errorText(data, 'Request failed.'));
  return data;
}

function repoUrl(action: 'stages' | 'status', repo: string, stageId?: string): string {
  const query = new URLSearchParams({ repo });
  if (stageId) query.set('stageId', stageId);
  return `/api/cli/${action}?${query}`;
}

function lockText(lock: RepoLock): string {
  if (lock.held === null) return 'Lock unknown';
  if (!lock.held) return 'Lock free';
  const owner = lock.owner;
  const holder = owner?.stage ? `stage ${owner.stage}` : owner ? `PID ${owner.pid}` : 'unknown owner';
  const stale = lock.stale ? ' (stale)' : '';
  return `Lock held by ${holder}${stale}`;
}

function stageSize(size: number): string {
  if (size < 1024) return `${size} KiB`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} MiB`;
  return `${(size / (1024 * 1024)).toFixed(1)} GiB`;
}

function StageRow({ stage, repo }: { stage: RepoStage; repo: string }) {
  const [status, setStatus] = useState<RepoStageStatus>(stage);
  const [message, setMessage] = useState('');
  const [refreshing, setRefreshing] = useState(false);

  const refreshStatus = async () => {
    setRefreshing(true);
    setMessage('');
    try {
      const result = await readJson<RepoStatusResponse>(repoUrl('status', repo, stage.stage_id));
      if (result.stages[0]) setStatus(result.stages[0]);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not refresh stage status.');
    } finally {
      setRefreshing(false);
    }
  };

  const copyNextAction = async () => {
    try {
      await copyText(status.next_action);
      setMessage('Copied.');
    } catch {
      setMessage('Could not copy the command.');
    }
  };

  const updated = status.updated_at ?? stage.updated_at;
  return (
    <tr className="border-t border-line">
      <th scope="row" className={`${CELL} break-all text-left font-mono font-normal text-text`}>{stage.stage_id}</th>
      <td className={`${CELL} break-words`}>{status.final_status ?? 'Unknown'}</td>
      <td className={`${CELL} break-words`}>{status.reason ?? '—'}</td>
      <td className={`${CELL} break-all`}>{updated ? <time dateTime={updated}>{updated}</time> : '—'}</td>
      <td className={`${CELL} whitespace-nowrap`}>{stageSize(stage.size_kb)}</td>
      <td className={CELL}>
        {status.running && <span className="block text-accent">Running</span>}
        {status.workspace_kept && <span className="block text-text" title={status.workspace_state ?? undefined}>Kept</span>}
        {status.unfinished_publish && <span className="block text-err">Unfinished publish</span>}
      </td>
      <td className={CELL}>
        <code className="block whitespace-pre-wrap break-all text-[11.5px] text-text">{status.next_action}</code>
        <div className="mt-1 flex flex-wrap gap-1">
          <button type="button" aria-label={`Copy next action for ${stage.stage_id}`} className={BUTTON} onClick={() => void copyNextAction()}>Copy</button>
          <button type="button" aria-label={`Refresh status for ${stage.stage_id}`} className={BUTTON} onClick={() => void refreshStatus()} disabled={refreshing}>Refresh status</button>
        </div>
        {message && <p role="status" className="mt-1 whitespace-pre-wrap break-words">{message}</p>}
      </td>
    </tr>
  );
}

function PruneDialog({ repo, onCancel, onDone }: {
  repo: string;
  onCancel: () => void;
  onDone: (output: PruneOutput & CliError) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [days, setDays] = useState('30');
  const [preview, setPreview] = useState<PrunePreview | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useDialogEscapeLayer(dialogRef);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const limit = Number(days);
    if (!isPruneDays(limit) || busy) return;
    setBusy(true);
    setError('');
    try {
      const response = await apiFetch('/api/cli/prune', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repo, days: limit, ...(preview ? { confirmed: true, token: preview.token } : {}) }),
      });
      const data = await response.json() as PruneResponse;
      if (preview && typeof data.stdout === 'string' && typeof data.stderr === 'string') {
        onDone({ stdout: data.stdout, stderr: data.stderr, error: data.error, code: data.code });
      } else if (response.ok && !preview) {
        setPreview(data as PrunePreview);
      } else {
        setError(errorText(data, 'Prune request failed.'));
        if (data.preview) setPreview(data.preview);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Prune request failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onCancel={(event) => { event.preventDefault(); if (!busy) onCancel(); }}
      className="m-auto max-h-[85vh] w-full max-w-[480px] rounded-[12px] border border-line2 bg-panel p-5 text-text shadow-xl backdrop:bg-black/60"
    >
      <form onSubmit={(event) => void submit(event)} className="space-y-4 text-[13px]">
        <h2 id={titleId} className="text-[15px] font-semibold">Prune old stages</h2>
        <p className="break-all text-muted">{repo}</p>
        <label className="flex items-center gap-2">
          Older than (days)
          <input type="number" min={1} max={3650} required className={`${FIELD} w-24`} value={days} disabled={busy}
            onChange={(event) => { setDays(event.target.value); setPreview(null); setError(''); }} />
        </label>
        {preview && (
          <div className="space-y-2">
            {preview.candidates.length === 0 ? <p>No old stages to remove.</p> : (
              <>
                <h3 className="font-medium">Would remove</h3>
                <ul className="max-h-[200px] divide-y divide-line overflow-y-auto rounded-[8px] border border-line">
                  {preview.candidates.map(({ stage_id, size }) => (
                    <li key={stage_id} className="flex justify-between gap-4 px-2.5 py-1.5">
                      <code className="break-all">{stage_id}</code><span className="shrink-0 text-muted">{size}</span>
                    </li>
                  ))}
                </ul>
                <p>Would free {preview.total} ({preview.bytes.toLocaleString()} bytes).</p>
                <p className="text-muted">Prune permanently deletes stage data. The CLI also cleans up leftover discarded checkouts. Repo activity can change what the CLI removes after the preview.</p>
              </>
            )}
          </div>
        )}
        {error && <p role="alert" className="whitespace-pre-wrap break-words text-err">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" className={BUTTON} onClick={onCancel} disabled={busy}>Cancel</button>
          <button type="submit" className={preview ? `${BUTTON} border-err/60 text-err` : BUTTON}
            disabled={busy || !isPruneDays(Number(days)) || preview?.candidates.length === 0}>
            {busy ? 'Working…' : preview ? 'Confirm prune' : 'Preview prune'}
          </button>
        </div>
      </form>
    </dialog>
  );
}

function RepoStages({ repo }: { repo: string }) {
  const [rows, setRows] = useState<RepoStagesResponse | null>(null);
  const [lock, setLock] = useState<RepoLock | null>(null);
  const [stagesError, setStagesError] = useState('');
  const [lockError, setLockError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [output, setOutput] = useState<(PruneOutput & CliError) | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setRows(null);
    setLock(null);
    setStagesError('');
    setLockError('');
    void readJson<RepoStagesResponse>(repoUrl('stages', repo), controller.signal).then(setRows).catch((error: Error) => {
      if (!controller.signal.aborted) setStagesError(error.message);
    });
    void readJson<RepoStatusResponse>(repoUrl('status', repo), controller.signal).then((status) => setLock(status.lock)).catch((error: Error) => {
      if (!controller.signal.aborted) setLockError(error.message);
    });
    return () => controller.abort();
  }, [repo, refresh]);

  return (
    <div className="space-y-3 text-[13px] text-muted">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="flex-1" role="status">{lock ? lockText(lock) : lockError ? 'Lock unavailable' : 'Checking repo lock…'}</p>
        <button type="button" className={BUTTON} onClick={() => setRefresh((value) => value + 1)}>Refresh stages</button>
        <button type="button" className={BUTTON} onClick={() => setDialogOpen(true)}>Prune old stages</button>
      </div>
      {lockError && <p role="alert" className="whitespace-pre-wrap break-words text-err">{lockError}</p>}
      {stagesError && <p role="alert" className="whitespace-pre-wrap break-words text-err">{stagesError}</p>}
      {!rows && !stagesError && <p role="status">Loading stages…</p>}
      {rows?.stages.length === 0 && <p>No stages for this repository.</p>}
      {!!rows?.stages.length && (
        <div className="overflow-x-auto rounded-[12px] border border-line bg-panel">
          <table className="w-full min-w-[650px] table-fixed text-[12px]">
            <thead className="bg-panel2 text-left text-text">
              <tr>
                <th scope="col" className={`${CELL} w-[16%]`}>Stage ID</th>
                <th scope="col" className={`${CELL} w-[9%]`}>Status</th>
                <th scope="col" className={`${CELL} w-[12%]`}>Reason</th>
                <th scope="col" className={`${CELL} w-[15%]`}>Updated</th>
                <th scope="col" className={`${CELL} w-[10%]`}>Size</th>
                <th scope="col" className={`${CELL} w-[13%]`}>Flags</th>
                <th scope="col" className={CELL}>Next action</th>
              </tr>
            </thead>
            <tbody>{rows.stages.map((stage) => <StageRow key={stage.stage_id} stage={stage} repo={repo} />)}</tbody>
          </table>
        </div>
      )}
      {dialogOpen && <PruneDialog repo={repo} onCancel={() => setDialogOpen(false)} onDone={(result) => {
        setDialogOpen(false);
        setOutput(result);
        setRefresh((value) => value + 1);
      }} />}
      {output && (
        <section aria-label="Prune result" className="space-y-2 rounded-[12px] border border-line bg-panel p-3">
          <h2 className="font-medium text-text">Prune result</h2>
          {output.error && <p role="alert" className="whitespace-pre-wrap break-words text-err">{errorText(output, 'Prune failed.')}</p>}
          <pre className="whitespace-pre-wrap break-words">{[output.stdout.trim(), output.stderr.trim()].filter(Boolean).join('\n')}</pre>
        </section>
      )}
    </div>
  );
}

export function StagesView({ initialRepo, onRepoChange }: { initialRepo?: string; onRepoChange?: (repo: string) => void }) {
  const lastRepo = useAppStore((state) => state.settings?.lastRepo);
  const repoId = useId();
  const [repos, setRepos] = useState<RepoInfo[] | null>(null);
  const [repoError, setRepoError] = useState('');
  const [localRepo, setLocalRepo] = useState<string>();

  useEffect(() => {
    const controller = new AbortController();
    void readJson<RepoInfo[]>('/api/repos', controller.signal).then((repos) => {
      if (!controller.signal.aborted) setRepos(repos.filter((entry) => entry.isGitRepo !== false));
    }).catch((error: Error) => {
      if (!controller.signal.aborted) setRepoError(error.message);
    });
    return () => controller.abort();
  }, []);

  const selected = (onRepoChange ? initialRepo : localRepo ?? initialRepo) ??
    repos?.find((repo) => repo.path === lastRepo)?.path ?? repos?.[0]?.path;
  const repo = repos?.find((item) => item.path === selected);
  if (repoError) return <p role="alert" className="text-[13px] text-err">{repoError}</p>;
  if (!repos) return <p role="status" className="text-[13px] text-muted">Loading repositories…</p>;
  if (repos.length === 0) return <p className="text-[13px] text-muted">No repositories discovered.</p>;

  return (
    <section aria-label="Repository stages" className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-center gap-2 text-[13px] text-muted">
        <label htmlFor={repoId}>Repository</label>
        <select id={repoId} className={`${FIELD} max-w-full`} value={repo?.path ?? ''} onChange={(event) => {
          if (onRepoChange) onRepoChange(event.target.value);
          else setLocalRepo(event.target.value);
        }}>
          {!repo && <option value="" disabled>Select a repository</option>}
          {repos.map((item) => <option key={item.path} value={item.path}>{item.path}</option>)}
        </select>
      </div>
      {repo ? <RepoStages key={repo.path} repo={repo.path} /> : <p className="text-[13px] text-muted">Repository is no longer discovered.</p>}
    </section>
  );
}
