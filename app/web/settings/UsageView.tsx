import { useEffect, useState } from 'react';
import type { CliUsageAmount, CliUsageBackend, CliUsageReport } from '../../shared/cliUsage.js';
import { COST_BASIS_LABEL } from '../../shared/costBasis.js';
import type { RepoInfo } from '../../shared/types.js';
import { formatBackendName } from '../format.js';
import { apiFetch } from '../state/serverAuth.js';

const USAGE_BASIS_LABEL = { ...COST_BASIS_LABEL, estimate_go_cap: 'Go plan estimate' };
const TOKEN_LABELS = new Map([
  ['in', 'Input'],
  ['cache_read', 'Cache read'],
  ['cache_write', 'Cache write'],
  ['out', 'Output'],
  ['reasoning', 'Reasoning'],
  ['thinking', 'Thinking'],
]);
const USD = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 6,
});
const FILTER_CLASS = 'w-full min-w-0 rounded-[8px] border border-line2 bg-panel2 px-2.5 py-1.5 text-[13px] text-text focus-visible:outline-2 focus-visible:outline-accent disabled:text-muted';
const HEADING_CLASS = 'text-[11px] font-medium uppercase tracking-[0.06em] text-dim';

type UsageRequest = { url: string; report: CliUsageReport } | { url: string; error: string };
type RepoOptions = { repos: RepoInfo[] } | { error: string };

function defaultSince(): string {
  const date = new Date();
  date.setDate(date.getDate() - 7);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

async function fetchUsage(url: string, signal: AbortSignal): Promise<CliUsageReport> {
  const response = await apiFetch(url, { signal });
  if (response.ok) return response.json() as Promise<CliUsageReport>;
  const detail = await response.json().catch(() => null) as { error?: unknown; code?: unknown } | null;
  const error = typeof detail?.error === 'string' ? detail.error : 'Could not load usage.';
  const code = detail?.code;
  const exit = typeof code === 'string' || typeof code === 'number' ? ` (exit ${code})` : '';
  throw new Error(`${error}${exit}`);
}

function formatAmount(amount: CliUsageAmount): string {
  return `${USD.format(amount.usd)}${amount.complete ? '' : ' (lower bound)'}`;
}

function roundCount(rounds: number): string {
  return `${rounds.toLocaleString()} ${rounds === 1 ? 'round' : 'rounds'}`;
}

function TokenCounts({ tokens }: { tokens: Record<string, number> }) {
  const counts = Object.entries(tokens);
  if (counts.length === 0) return <p className="text-[12px] text-muted">No token counts available.</p>;
  return (
    <dl aria-label="Tokens" className="flex flex-wrap gap-x-4 gap-y-1 text-[12px]">
      {counts.map(([key, count]) => (
        <div key={key} className="flex items-baseline gap-1.5">
          <dt className="text-muted">{TOKEN_LABELS.get(key) ?? key.replaceAll('_', ' ')}</dt>
          <dd className="tabular-nums text-text">{count.toLocaleString()}</dd>
        </div>
      ))}
    </dl>
  );
}

function BackendUsage({ backend }: { backend: CliUsageBackend }) {
  const cost = backend.cost;
  const amount = cost && ('estimated_cost_usd' in cost ? cost.estimated_cost_usd : cost.subscription_equivalent_usd);
  return (
    <article className="divide-y divide-line rounded-[12px] border border-line bg-panel">
      <div className="space-y-1.5 px-4 py-3">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h3 className="min-w-0 text-[13.5px] font-semibold text-text [overflow-wrap:anywhere]">{formatBackendName(backend.backend)}</h3>
          <span className="text-[12px] text-muted">{roundCount(backend.rounds)}</span>
        </div>
        <TokenCounts tokens={backend.tokens} />
        {backend.tokens_complete === false && (
          <p className="text-[12px] text-muted">Some token counts could not be determined for this period.</p>
        )}
        <p className="text-[12px] text-muted">
          {amount ? (
            <>
              {USAGE_BASIS_LABEL[amount.basis]} <span className="tabular-nums text-text">{formatAmount(amount)}</span>
            </>
          ) : 'Subscription quota'}
        </p>
      </div>
      {backend.models.length > 0 && (
        <ul aria-label="Models" className="divide-y divide-line bg-panel2/50">
          {backend.models.map((model) => (
            <li key={model.model} className="space-y-1 px-4 py-2.5">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span className="min-w-0 font-mono text-[12px] text-text [overflow-wrap:anywhere]">{model.model}</span>
                <span className="text-[12px] text-muted">{roundCount(model.rounds)}</span>
              </div>
              <TokenCounts tokens={model.tokens} />
            </li>
          ))}
        </ul>
      )}
    </article>
  );
}

export function UsageView() {
  const [since, setSince] = useState(defaultSince);
  const [repo, setRepo] = useState('');
  const [options, setOptions] = useState<RepoOptions | null>(null);
  const [result, setResult] = useState<UsageRequest | null>(null);
  const [retry, setRetry] = useState(0);

  const query = new URLSearchParams({ since });
  if (repo) query.set('repo', repo);
  const url = since ? `/api/cli/usage?${query}` : '';

  useEffect(() => {
    const controller = new AbortController();
    void apiFetch('/api/repos', { signal: controller.signal })
      .then((response): Promise<RepoInfo[]> => {
        if (!response.ok) throw new Error('Could not load repositories.');
        return response.json() as Promise<RepoInfo[]>;
      })
      .then((repos) => {
        if (!controller.signal.aborted) setOptions({ repos: repos.filter((entry) => entry.isGitRepo !== false) });
      })
      .catch(() => {
        if (!controller.signal.aborted) setOptions({ error: 'Could not load repositories.' });
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    setResult(null);
    void fetchUsage(url, controller.signal)
      .then((report) => {
        if (!controller.signal.aborted) setResult({ url, report });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setResult({ url, error: error instanceof Error ? error.message : 'Could not load usage.' });
        }
      });
    return () => controller.abort();
  }, [url, retry]);

  const repos = options && 'repos' in options ? options.repos : [];
  const nameCounts = new Map<string, number>();
  for (const item of repos) {
    nameCounts.set(item.name, (nameCounts.get(item.name) ?? 0) + 1);
  }
  const current = result?.url === url ? result : null;
  const report = current && 'report' in current ? current.report : null;

  return (
    <div className="min-w-0 space-y-5">
      <div className="flex flex-wrap gap-3 rounded-[12px] border border-line bg-panel px-4 py-3">
        <label className="min-w-0 flex-[1_1_9rem] space-y-1">
          <span className="text-[12px] font-medium text-text">Since</span>
          <input type="date" value={since} onChange={(event) => setSince(event.target.value)} className={FILTER_CLASS} />
        </label>
        <label className="min-w-0 flex-[2_1_12rem] space-y-1">
          <span className="text-[12px] font-medium text-text">Repository</span>
          <select
            value={repo}
            title={repo || undefined}
            disabled={repos.length === 0}
            onChange={(event) => setRepo(event.target.value)}
            className={FILTER_CLASS}
          >
            <option value="">All repositories</option>
            {repos.map((item) => (
              <option key={item.path} value={item.path}>
                {nameCounts.get(item.name) === 1 ? item.name : item.path}
              </option>
            ))}
          </select>
        </label>
        {options && 'error' in options && <p role="alert" className="w-full text-[12px] text-err">{options.error}</p>}
      </div>

      {!since && <p className="text-[13px] text-muted">Choose a start date.</p>}
      {url && !current && <p role="status" className="text-[13px] text-muted">Loading usage…</p>}
      {current && 'error' in current && (
        <div className="flex flex-wrap items-center gap-3 rounded-[8px] border border-err/50 bg-err/10 px-3 py-2">
          <p role="alert" className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[12.5px] text-err">{current.error}</p>
          <button
            type="button"
            onClick={() => setRetry((attempt) => attempt + 1)}
            className="rounded-[8px] border border-line2 bg-panel2 px-2.5 py-1 text-[12px] text-text hover:border-accent"
          >
            Retry
          </button>
        </div>
      )}
      {report && report.backends.length === 0 && (
        <p role="status" className="text-[13px] text-muted">No usage for this date and repository selection.</p>
      )}
      {report && report.totals.length > 0 && (
        <section aria-label="Cost totals" className="space-y-2.5">
          <h2 className={HEADING_CLASS}>Cost totals</h2>
          <dl className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-2">
            {report.totals.map((total) => (
              <div key={total.basis} className="rounded-[12px] border border-line bg-panel px-4 py-3">
                <dt className="text-[12px] text-muted">{USAGE_BASIS_LABEL[total.basis]}</dt>
                <dd className="mt-0.5 text-[15px] font-semibold tabular-nums text-text [overflow-wrap:anywhere]">{formatAmount(total)}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}
      {report && report.backends.length > 0 && (
        <section aria-label="Usage by backend" className="space-y-2.5">
          <h2 className={HEADING_CLASS}>Usage by backend</h2>
          {report.backends.map((backend) => <BackendUsage key={backend.backend} backend={backend} />)}
        </section>
      )}
    </div>
  );
}
