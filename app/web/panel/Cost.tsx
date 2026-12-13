import { COST_BASIS_LABEL } from '../../shared/costBasis.js';
import { defaultSubscriptionFor, resolveCoordinatorSubscription } from '../../shared/subscriptions.js';
import type {
  AgyQuotaRow,
  Backend,
  ClaudeQuotaAccount,
  ClaudeQuotaRow,
  CostLine,
  ProviderQuotaAccount,
  QuotaView,
  Subscription,
  Team,
} from '../../shared/types.js';
import { useAppStore } from '../state/store.js';
import { formatBackendName, formatUsd } from './panelTree.js';
import { sumCostLines, type CostTotal } from './sessionTotals.js';

export interface CostProps {
  lines: CostLine[];
  quota: QuotaView | null;
  team?: Team;
  fileCount?: number;
  expanded: boolean;
  onToggle: () => void;
}

const BACKEND_SWATCH: Partial<Record<Backend | string, string>> = {
  claude: 'bg-claude',
  opencode: 'bg-opencode',
  agy: 'bg-agy',
  deepseek: 'bg-deepseek',
  codex: 'bg-codex',
};

const NO_SUBSCRIPTIONS: Subscription[] = [];
type KnownAgyQuotaRow = AgyQuotaRow & { leftPct: number };
type KnownPlanRow = ClaudeQuotaRow & { leftPct: number };
type OpenCodeAccount = Pick<ProviderQuotaAccount, 'subscriptionId' | 'name'> & { rows: KnownPlanRow[] };

function formatCostAmount(usd: number, lowerBound: boolean, legacy = false): string {
  const amount = formatUsd(usd);
  if (!lowerBound) return amount;
  return legacy ? `${amount}+` : `≥ ${amount}`;
}

export function CostSubtotals({ totals }: { totals: CostTotal[] }) {
  return (
    <span className="block space-y-0.5">
      {totals.map(({ basis, backend, usd, partial }) => (
        <span key={basis ?? backend} className="flex items-baseline justify-between gap-1.5">
          <span className="min-w-0 text-[10.5px] leading-tight text-muted">
            {basis ? COST_BASIS_LABEL[basis] : formatBackendName(backend ?? '')}
          </span>
          <span className="whitespace-nowrap font-mono font-semibold text-text">{formatCostAmount(usd, partial, basis === null)}</span>
        </span>
      ))}
    </span>
  );
}

function planSubscriptionFor(backend: 'claude' | 'codex', subscriptions: Subscription[], team?: Team): Subscription | null {
  if (team?.coordinator.backend === backend) {
    return resolveCoordinatorSubscription(subscriptions, team.coordinator);
  }
  return defaultSubscriptionFor(subscriptions, backend);
}

function planAccountFor(
  backend: 'claude' | 'codex',
  quota: QuotaView | null,
  subscriptions: Subscription[],
  team?: Team,
): ClaudeQuotaAccount | null {
  const sub = planSubscriptionFor(backend, subscriptions, team);
  return quota?.[backend]?.find((account) => account.subscriptionId === sub?.id) ?? null;
}

function codexHeadlineRow(account: ClaudeQuotaAccount | null): ClaudeQuotaRow | null {
  return account?.rows.find((r) => r.key === 'five_hour') ?? account?.rows[0] ?? null;
}

function claudeModelFamily(model: string): string | undefined {
  return model.toLowerCase().match(/\b(opus|sonnet|haiku|fable)\b/)?.[1];
}

function claudeHeadlineRow(account: ClaudeQuotaAccount | null, team?: Team): KnownPlanRow | null {
  const model = team?.coordinator.backend === 'claude' ? claudeModelFamily(team.coordinator.model) : undefined;
  let lowest: KnownPlanRow | null = null;
  for (const row of account?.rows ?? []) {
    if (row.leftPct === null) continue;
    if (row.key !== 'five_hour' && row.key !== 'seven_day') {
      const scopedModel = /^(?:model:|seven_day_)(.+)$/.exec(row.key)?.[1];
      if (!model || !scopedModel || claudeModelFamily(scopedModel) !== model) continue;
    }
    if (!lowest || row.leftPct < lowest.leftPct) lowest = { ...row, leftPct: row.leftPct };
  }
  return lowest;
}

function barColor(pct: number, fallback: string): string {
  if (pct <= 10) {
    return 'bg-err';
  }
  if (pct < 25) {
    return 'bg-warn';
  }
  return fallback;
}

function getQuotaSnippet(
  quota: QuotaView | null,
  claudeAccount: ClaudeQuotaAccount | null,
  codexAccount: ClaudeQuotaAccount | null,
  agyPools: KnownAgyQuotaRow[],
  opencodeAccounts: OpenCodeAccount[],
  team?: Team,
): { backend: Backend; text: string } | null {
  if (!quota) {
    return null;
  }
  const preferredOrder: Backend[] = [];
  if (team) {
    preferredOrder.push(team.coordinator.backend);
    for (const impl of team.implementers) {
      if (!preferredOrder.includes(impl.backend)) {
        preferredOrder.push(impl.backend);
      }
    }
  }
  for (const fallback of ['claude', 'codex', 'agy', 'opencode'] as const) {
    if (!preferredOrder.includes(fallback)) {
      preferredOrder.push(fallback);
    }
  }

  for (const backend of preferredOrder) {
    if (backend === 'claude') {
      const row = claudeHeadlineRow(claudeAccount, team);
      if (row) return { backend, text: `Claude · ${row.label} · ${row.leftPct}% left` };
    }
    if (backend === 'codex') {
      const row = codexHeadlineRow(codexAccount);
      if (row && row.leftPct !== null) {
        return { backend, text: `Codex ${row.leftPct}% left` };
      }
    }
    if (backend === 'agy' && agyPools[0]) {
      return { backend: 'agy', text: `Agy ${agyPools[0].leftPct}% left` };
    }
    if (backend === 'opencode' && opencodeAccounts.length > 0) {
      const limits = opencodeAccounts.flatMap(({ name, rows }) => rows.map((row) => ({ ...row, name })));
      const lowest = limits.reduce((left, right) => right.leftPct < left.leftPct ? right : left);
      const name = /^OpenCode\b/i.test(lowest.name) ? lowest.name : `OpenCode · ${lowest.name}`;
      return { backend, text: `${name} · ${lowest.label} · ${lowest.leftPct}% left` };
    }
  }
  return null;
}

function roleForBackend(backend: Backend, team?: Team): string | null {
  if (!team) {
    return null;
  }
  const isCoord = team.coordinator.backend === backend;
  const isCoder = team.implementers.some((impl) => impl.backend === backend);
  if (isCoord && isCoder) {
    return 'Coordinator · Coder';
  }
  if (isCoord) {
    return 'Coordinator';
  }
  if (isCoder) {
    return 'Coder';
  }
  return null;
}

interface BackendQuotaInfoProps {
  backend: Backend;
  quota: QuotaView | null;
  claudeAccount: ClaudeQuotaAccount | null;
  codexAccount: ClaudeQuotaAccount | null;
  agyPools: KnownAgyQuotaRow[];
  opencodeAccounts: OpenCodeAccount[];
}

function QuotaMeter({ label, percent, color }: { label: string; percent: number; color: string }) {
  const width = Math.min(100, Math.max(0, percent));
  return (
    <div className="mt-1.5 space-y-1">
      <div className="flex items-baseline justify-between gap-2 text-[10.5px] text-muted">
        <span>{label}</span>
        <span className="shrink-0">{percent}% quota left</span>
      </div>
      <div className="h-[3px] overflow-hidden rounded-full bg-panel">
        <div className={`h-full rounded-full ${barColor(percent, color)}`} style={{ width: `${width}%` }} />
      </div>
    </div>
  );
}

function BackendQuotaInfo({ backend, quota, claudeAccount, codexAccount, agyPools, opencodeAccounts }: BackendQuotaInfoProps) {
  if (!quota) {
    return null;
  }
  if (backend === 'claude') {
    const rows = claudeAccount?.rows.filter((row): row is KnownPlanRow => row.leftPct !== null) ?? [];
    if (!claudeAccount || rows.length === 0) {
      return <div className="mt-1 text-[10.5px] text-dim">Plan quota unavailable</div>;
    }
    return rows.map((row) => (
      <QuotaMeter key={row.key} label={`${claudeAccount.name} · ${row.label}`} percent={row.leftPct} color="bg-claude" />
    ));
  }
  if (backend === 'codex') {
    const row = codexHeadlineRow(codexAccount);
    if (!codexAccount || !row || row.leftPct === null) {
      return <div className="mt-1 text-[10.5px] text-dim">Plan quota unavailable</div>;
    }
    return (
      <QuotaMeter label={`${codexAccount.name} · ${row.label}`} percent={row.leftPct} color="bg-codex" />
    );
  }
  if (backend === 'agy') {
    return agyPools.map((row) => (
      <QuotaMeter
        key={`${row.group}/${row.bucket}`}
        label={`${row.group} · ${row.bucket.replace(/ Limit Remaining$/i, '')}`}
        percent={row.leftPct}
        color="bg-agy"
      />
    ));
  }
  if (backend === 'opencode') {
    if (!quota.show.opencode) return null;
    if (opencodeAccounts.length === 0) {
      return <div className="mt-1 text-[10.5px] text-dim">OpenCode Go limits unavailable</div>;
    }
    return opencodeAccounts.map(({ subscriptionId, name, rows }) => (
      <div key={subscriptionId} className="mt-1.5">
        <div className="text-[10.5px] text-muted">{name}</div>
        {rows.map((row) => <QuotaMeter key={row.key} label={row.label} percent={row.leftPct} color="bg-opencode" />)}
      </div>
    ));
  }
  return <div className="mt-1 text-[10.5px] text-dim">Pay-as-you-go</div>;
}

export function Cost({ lines, quota, team, fileCount = 0, expanded, onToggle }: CostProps) {
  const subscriptions = useAppStore((state) => state.settings?.subscriptions ?? NO_SUBSCRIPTIONS);
  const totals = sumCostLines(lines);
  const claudeAccount = planAccountFor('claude', quota, subscriptions, team);
  const codexAccount = planAccountFor('codex', quota, subscriptions, team);
  const agyPools = quota?.show.agy
    ? quota.agy
        .filter((row): row is KnownAgyQuotaRow => !row.disabled && row.leftPct !== null)
        .sort((left, right) => left.leftPct - right.leftPct)
    : [];
  const opencodeAccounts = quota?.show.opencode
    ? (quota.opencode ?? []).map(({ subscriptionId, name, rows }) => ({
        subscriptionId,
        name,
        rows: rows.filter((row): row is KnownPlanRow => row.leftPct !== null),
      })).filter(({ rows }) => rows.length > 0)
    : [];
  const snippet = getQuotaSnippet(quota, claudeAccount, codexAccount, agyPools, opencodeAccounts, team);
  const quotaInfo = { quota, claudeAccount, codexAccount, agyPools, opencodeAccounts };

  return (
    <footer className="shrink-0 border-t border-line bg-panel text-[12px]">
      {expanded && (
        <div
          data-testid="cost-drawer"
          className="max-h-[260px] space-y-2 overflow-y-auto border-b border-line bg-win/70 px-3 py-2.5"
        >
          <div className="text-[11px] font-semibold text-text">Session Cost &amp; Quota</div>
          {totals.length > 0 && <CostSubtotals totals={totals} />}

          {lines.length === 0 ? (
            <p className="m-0 text-[11.5px] text-muted">No cost data recorded yet.</p>
          ) : (
            <div className="space-y-1.5">
              {lines.map((line, index) => {
                const role = line.basis === undefined ? roleForBackend(line.backend, team)
                  : line.basis === 'coordinator_reported' ? 'Coordinator' : 'Coder';
                const firstBackendRow = lines.findIndex((entry) => entry.backend === line.backend) === index;
                return (
                  <div
                    key={`${line.backend}:${String(line.basis)}`}
                    className="rounded-[8px] border border-line bg-panel2/60 px-2.5 py-2"
                  >
                    <div className="flex items-center gap-1.5">
                      <span
                        aria-hidden="true"
                        className={`h-2 w-2 shrink-0 rounded-full ${BACKEND_SWATCH[line.backend] ?? 'bg-dim'}`}
                      />
                      <span className="font-semibold text-text">{formatBackendName(line.backend)}</span>
                      {role && (
                        <span className="rounded bg-panel px-1.5 py-0.5 text-[10px] text-muted">
                          {role}
                        </span>
                      )}
                      {line.rounds > 0 && (
                        <span className="text-[11px] text-dim">
                          {line.rounds} {line.rounds === 1 ? 'round' : 'rounds'}
                        </span>
                      )}
                      {line.basis == null && (
                        <span className="ml-auto font-mono text-[11.5px] text-text">
                          {line.costUsd !== null ? formatCostAmount(line.costUsd, line.lowerBound === true, true) : '—'}
                        </span>
                      )}
                    </div>
                    {line.basis && (
                      <div className="mt-1 flex items-baseline justify-between gap-2 text-[10.5px] text-muted">
                        <span>{COST_BASIS_LABEL[line.basis]}</span>
                        <span className="whitespace-nowrap font-mono text-[11.5px] text-text">
                          {line.costUsd === null ? 'Unavailable' : formatCostAmount(line.costUsd, line.lowerBound === true)}
                        </span>
                      </div>
                    )}
                    {line.tokens && (
                      <div className="mt-1 font-mono text-[10.5px] text-muted">{line.tokens}</div>
                    )}
                    {firstBackendRow && <BackendQuotaInfo backend={line.backend} {...quotaInfo} />}
                  </div>
                );
              })}
            </div>
          )}
          {claudeAccount && !lines.some((line) => line.backend === 'claude') && (
            <div className="rounded-[8px] border border-line bg-panel2/60 px-2.5 py-2">
              <BackendQuotaInfo backend="claude" {...quotaInfo} />
            </div>
          )}
        </div>
      )}

      <button
        type="button"
        data-testid="cost-footer-toggle"
        aria-expanded={expanded}
        onClick={onToggle}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left hover:bg-panel2/50"
      >
        <span className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-muted">
          {snippet ? (
            <>
              <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${BACKEND_SWATCH[snippet.backend] ?? 'bg-dim'}`}
              />
              <span className="truncate text-text">{snippet.text}</span>
            </>
          ) : (
            <span className="truncate">Session cost &amp; quota</span>
          )}
          {fileCount > 0 && (
            <span className="shrink-0 text-dim">
              · {fileCount} {fileCount === 1 ? 'file' : 'files'}
            </span>
          )}
        </span>

        <span className="inline-flex min-w-0 items-center gap-1.5 text-[11.5px]">
          {totals.length > 0 ? <CostSubtotals totals={totals} /> : <span className="font-mono text-text">—</span>}
          <span className="text-[10px] text-muted" aria-hidden="true">
            {expanded ? '▴' : '▾'}
          </span>
        </span>
      </button>
    </footer>
  );
}
