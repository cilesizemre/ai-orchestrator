import { useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { AgyQuotaRow, ProviderQuotaAccount, QuotaView } from '../../shared/types.js';
import { formatBackendName, formatLocalTime } from '../format.js';
import { useEscapeLayer } from '../layout/escapeStack.js';
import { useAppStore } from '../state/store.js';

const LOW_QUOTA_PCT = 10;
const OPENCODE_SPEND_TOOLTIP = 'Local estimate from rounds with summary.json';

const SWATCH_CLASS = {
  agy: 'bg-agy',
  opencode: 'bg-opencode',
  claude: 'bg-claude',
  deepseek: 'bg-deepseek',
  codex: 'bg-codex',
} as const;

type Provider = keyof typeof SWATCH_CLASS;
type PlanProvider = Exclude<Provider, 'deepseek'>;

interface Limit {
  key: string;
  label: string;
  title: string;
  leftPct: number | null;
  reset: string | null;
  disabled?: boolean;
}

interface LimitGroup {
  key: string;
  label: string;
  title?: string;
  error?: string | null;
  limits: Limit[];
}

interface Plan {
  backend: PlanProvider;
  groups: LimitGroup[];
  error?: string | null;
}

function formatRelativeTime(value: string): string {
  const at = Date.parse(value);
  if (!Number.isFinite(at)) {
    return value;
  }
  const diffMs = Math.max(0, Date.now() - at);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) {
    return 'just now';
  }
  if (mins < 60) {
    return `${mins}m ago`;
  }
  const hours = Math.floor(mins / 60);
  if (hours < 24) {
    return `${hours}h ago`;
  }
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function shortGroup(group: string): string {
  if (group === 'Gemini Models') {
    return 'Gemini';
  }
  if (group === 'Claude and GPT models' || group === 'Claude/GPT Models') {
    return 'Claude/GPT';
  }
  return group;
}

function shortBucket(bucket: string): string {
  if (bucket.includes('Weekly')) {
    return 'weekly';
  }
  if (bucket.includes('Five Hour')) {
    return '5h';
  }
  return bucket;
}

function agyGroups(rows: AgyQuotaRow[]): LimitGroup[] {
  const groups = new Map<string, LimitGroup>();
  const nameCounts = new Map<string, number>();
  for (const row of rows) {
    let group = groups.get(row.group);
    if (!group) {
      const label = shortGroup(row.group);
      nameCounts.set(label, (nameCounts.get(label) ?? 0) + 1);
      group = { key: row.group, label, title: row.group, limits: [] };
      groups.set(row.group, group);
    }
    group.limits.push({
      ...row,
      key: `${row.group}/${row.bucket}`,
      label: shortBucket(row.bucket),
      title: `${row.group} · ${row.bucket}`,
    });
  }
  for (const group of groups.values()) {
    if ((nameCounts.get(group.label) ?? 0) > 1) {
      group.label = group.key;
    }
    // Keep the short window first, then preserve the order reported by the provider.
    group.limits.sort((a, b) => Number(b.label === '5h') - Number(a.label === '5h'));
  }
  return [...groups.values()];
}

function accountGroups(accounts: ProviderQuotaAccount[], backend: Exclude<PlanProvider, 'agy'>): LimitGroup[] {
  const prefix = `${formatBackendName(backend)} · `;
  return accounts.map((account) => ({
    key: account.subscriptionId,
    label: accounts.length === 1 && account.name.startsWith(prefix) ? account.name.slice(prefix.length) : account.name,
    title: account.name,
    error: account.error,
    limits: account.rows.map((row) => ({
      ...row,
      label: backend === 'codex' ? row.label.replace(/^codex · /, '') : row.label,
      title: `${account.name} · ${row.label}`,
    })),
  }));
}

function quotaPlans(quota: QuotaView): Plan[] {
  const plans: Plan[] = [];
  if (quota.show.agy) {
    plans.push({ backend: 'agy', groups: agyGroups(quota.agy), error: quota.agyError });
  }
  if (quota.claude.length > 0) {
    plans.push({ backend: 'claude', groups: accountGroups(quota.claude, 'claude') });
  }
  if (quota.codex?.length) {
    plans.push({ backend: 'codex', groups: accountGroups(quota.codex, 'codex') });
  }
  if (quota.show.opencode) {
    plans.push({ backend: 'opencode', groups: accountGroups(quota.opencode ?? [], 'opencode') });
  }
  return plans;
}

function hasKnownLimit(limit: Limit): limit is Limit & { leftPct: number } {
  return !limit.disabled && limit.leftPct !== null;
}

function hasUnavailableLimits(plan: Plan): boolean {
  return Boolean(plan.error) || plan.groups.length === 0 || plan.groups.some((group) =>
    group.error || group.limits.length === 0 || group.limits.some((limit) => !limit.disabled && limit.leftPct === null),
  );
}

function quotaSummary(plans: Plan[]): { text: string; warning: boolean } {
  const limits = plans.flatMap((plan) => plan.groups.flatMap((group) => group.limits)).filter(hasKnownLimit);
  const exhausted = limits.filter((limit) => limit.leftPct <= 0).length;
  const low = limits.filter((limit) => limit.leftPct > 0 && limit.leftPct <= LOW_QUOTA_PCT).length;
  if (exhausted || low) {
    const warnings = [];
    if (exhausted) warnings.push(`${exhausted} exhausted`);
    if (low) warnings.push(`${low} low`);
    return { text: warnings.join(' · '), warning: true };
  }
  if (plans.some(hasUnavailableLimits)) {
    return { text: limits.length > 0 ? 'Some limits unavailable' : 'Limits unavailable', warning: true };
  }
  return { text: limits.length > 0 ? 'No quota warnings' : 'No live limits', warning: false };
}

function planSummary(plan: Plan): { text: string; tone: string; hasKnownLimits: boolean } {
  const lowest = plan.groups.flatMap((group) => group.limits)
    .filter(hasKnownLimit)
    .reduce<(Limit & { leftPct: number }) | undefined>(
      (min, current) => !min || current.leftPct < min.leftPct ? current : min,
      undefined,
    );
  if (!lowest) {
    return { text: hasUnavailableLimits(plan) ? 'Unavailable' : 'No live limits', tone: 'text-dim', hasKnownLimits: false };
  }

  const count = plan.groups.length;
  const prefix = count > 1 ? `${count} ${plan.backend === 'agy' ? 'groups' : 'accounts'} · ` : '';
  return { text: `${prefix}${lowest.leftPct}% ${lowest.label}`, tone: limitTone(lowest) || 'text-dim', hasKnownLimits: true };
}

function limitTone(limit: Limit): string {
  if (!hasKnownLimit(limit)) return 'text-dim';
  if (limit.leftPct <= 0) return 'text-err';
  if (limit.leftPct <= LOW_QUOTA_PCT) return 'text-warn';
  return '';
}

function LimitRow({ limit, backend }: { limit: Limit; backend: PlanProvider }) {
  const value = limit.disabled ? 'Disabled' : limit.leftPct === null ? 'Unknown' : `${limit.leftPct}% left`;
  return (
    <div data-testid={`quota-${backend}-row`} className="quota-limit-row">
      <span title={limit.title} className="min-w-0 break-words text-muted">{limit.label}</span>
      <span className={`whitespace-nowrap font-medium ${limitTone(limit)}`}>{value}</span>
      {limit.reset && <span className="min-w-0 break-words text-right text-dim">Resets {formatLocalTime(limit.reset)}</span>}
    </div>
  );
}

function PlanGroups({ plan }: { plan: Plan }) {
  const { backend, groups, error } = plan;
  return (
    <>
      {groups.map((group) => (
        <div key={group.key} data-testid={`quota-${backend}-${backend === 'agy' ? 'group' : 'account'}`} className="space-y-1">
          <div className="min-w-0 break-words font-medium" title={group.title}>{group.label}</div>
          {group.limits.map((limit) => <LimitRow key={limit.key} limit={limit} backend={backend} />)}
          {group.limits.length === 0 && (
            <p data-testid={`quota-${backend}-unavailable`} title={group.error ?? undefined} className="text-muted">
              Plan limits unavailable
            </p>
          )}
        </div>
      ))}
      {error && (
        <p data-testid="quota-agy-error" title={error} className="break-words text-err">{error}</p>
      )}
      {groups.length === 0 && !error && <p className="text-muted">Plan limits unavailable</p>}
    </>
  );
}

interface ProviderSectionProps {
  backend: Provider;
  accordion: string;
  open: boolean;
  onSelect: (backend: Provider) => void;
  summary: string;
  tone?: string;
  children: ReactNode;
}

function ProviderSection({
  backend,
  accordion,
  open,
  onSelect,
  summary,
  tone = 'text-dim',
  children,
}: ProviderSectionProps) {
  return (
    <details name={accordion} open={open} data-testid={`quota-provider-${backend}`} className="quota-provider border-b border-line last:border-b-0">
      <summary
        className="quota-provider-heading flex cursor-pointer items-center gap-2 rounded-[5px] px-1.5 py-2 hover:bg-panel2"
        onClick={(event) => {
          event.preventDefault();
          onSelect(backend);
        }}
      >
        <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${SWATCH_CLASS[backend]}`} />
        <span className="min-w-0 shrink-0 font-medium">{formatBackendName(backend)}</span>
        <span className={`ml-auto truncate text-right text-[11px] ${tone}`} title={summary}>{summary}</span>
        <span aria-hidden="true" className="quota-provider-chevron" />
      </summary>
      <div className="max-h-40 space-y-2 overflow-y-auto overscroll-contain px-2 pt-2 pb-2.5 pl-[19px] text-[11.5px]">
        {children}
      </div>
    </details>
  );
}

function QuotaProviders({ plans, quota, accordion }: { plans: Plan[]; quota: QuotaView; accordion: string }) {
  // Undefined means no manual choice yet, while null means the user closed the current group.
  const [selection, setSelection] = useState<Provider | null>();
  const first = plans[0]?.backend ?? (quota.show.deepseek ? 'deepseek' : null);
  const expanded = selection === undefined ? first : selection;
  const select = (backend: Provider): void => setSelection(expanded === backend ? null : backend);

  if (!first) return <p className="px-1.5 py-2 text-muted">No quota providers configured</p>;

  return (
    <div>
      {plans.map((plan) => {
        const summary = planSummary(plan);
        const groups = <PlanGroups plan={plan} />;
        return (
          <ProviderSection
            key={plan.backend}
            backend={plan.backend}
            accordion={accordion}
            open={expanded === plan.backend}
            onSelect={select}
            summary={summary.text}
            tone={summary.tone}
          >
            {plan.backend === 'opencode' ? (
              <div data-testid="quota-opencode" className="space-y-2">
                {groups}
                {!summary.hasKnownLimits && (
                  <OpenCodeQuotaFallback monthlyUsd={quota.opencodeMonthUsd} lastHitAt={quota.opencodeLimitHitAt} />
                )}
              </div>
            ) : groups}
          </ProviderSection>
        );
      })}
      {quota.show.deepseek && (
        <ProviderSection
          backend="deepseek"
          accordion={accordion}
          open={expanded === 'deepseek'}
          onSelect={select}
          summary="Paid per token"
        >
          <p className="text-muted">no live quota (paid per token)</p>
        </ProviderSection>
      )}
    </div>
  );
}

function OpenCodeQuotaFallback({ monthlyUsd, lastHitAt }: { monthlyUsd: number | null; lastHitAt: string | null }) {
  return (
    <>
      {monthlyUsd !== null && (
        <p className="text-muted" title={OPENCODE_SPEND_TOOLTIP}>Local monthly estimate ${monthlyUsd.toFixed(2)}</p>
      )}
      {lastHitAt && (
        <p data-testid="quota-opencode-limit" className="text-muted">
          Last recorded limit hit {formatRelativeTime(lastHitAt)}
        </p>
      )}
    </>
  );
}

export function QuotaBlock() {
  const quota = useAppStore((state) => state.quota);
  const id = useId();
  const titleId = `${id}-title`;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const detailsRef = useRef<HTMLElement>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  useEscapeLayer(() => {
    detailsRef.current?.hidePopover();
    triggerRef.current?.focus();
  }, { enabled: detailsOpen });
  const plans = quota ? quotaPlans(quota) : [];
  const summary = quota ? quotaSummary(plans) : { text: 'Checking quota...', warning: false };

  return (
    <section aria-label="Quota" data-testid="quota-block" className="sidebar-quota shrink-0 border-t border-line px-2.5 py-2">
      <button
        ref={triggerRef}
        type="button"
        popoverTarget={id}
        aria-controls={id}
        className="quota-summary-trigger flex min-h-12 w-full cursor-pointer items-center gap-2 rounded-[7px] border border-line bg-panel2 px-2 py-1.5 text-left hover:border-line2"
      >
        <span
          aria-hidden="true"
          className={`grid h-6 w-6 shrink-0 place-items-center rounded-[6px] text-[15px] ${
            summary.warning ? 'bg-warn/10 text-warn' : 'bg-accent/10 text-accent'
          }`}
        >
          ◴
        </span>
        <span className="grid min-w-0 gap-0.5">
          <span className="text-[13px] leading-tight font-semibold">Quota</span>
          <span data-testid="quota-summary" className={`text-[11px] leading-tight ${summary.warning ? 'text-warn' : 'text-muted'}`}>
            {summary.text}
          </span>
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1 text-[11px] whitespace-nowrap text-muted">
          View limits <span aria-hidden="true" className="text-[15px] leading-none">›</span>
        </span>
      </button>

      <section
        ref={detailsRef}
        id={id}
        popover="auto"
        onToggle={(event) => {
          if (event.target === event.currentTarget) setDetailsOpen(event.newState === 'open');
        }}
        aria-labelledby={titleId}
        data-testid="quota-details"
        className="quota-details rounded-[9px] border border-line2 bg-panel p-3 text-[13px] text-text shadow-xl"
      >
        <header className="mb-2 flex shrink-0 items-start justify-between gap-2">
          <div>
            <h2 id={titleId} className="text-[14px] font-semibold">Quota limits</h2>
            {quota && <p className="text-[11px] text-dim">Checked {formatLocalTime(quota.checkedAt)}</p>}
          </div>
          <button
            type="button"
            popoverTarget={id}
            popoverTargetAction="hide"
            aria-label="Close quota limits"
            className="grid h-7 w-7 shrink-0 cursor-pointer place-items-center rounded-[5px] text-[16px] leading-none hover:bg-panel2"
          >
            ×
          </button>
        </header>
        <div className="min-h-0 overflow-y-auto overscroll-contain">
          {quota ? <QuotaProviders quota={quota} plans={plans} accordion={`${id}-providers`} /> : <p className="px-1.5 py-2 text-muted">Checking quota...</p>}
        </div>
      </section>
    </section>
  );
}
