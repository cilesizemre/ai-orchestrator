import { useRef, useState } from 'react';
import { implementerRouteKey } from '../../shared/implementerRoutes.js';
import { resolveCoordinatorSubscription } from '../../shared/subscriptions.js';
import type { CoordinatorMode, SessionMeta, SessionStatus, Subscription, Team } from '../../shared/types.js';
import { formatAccountRoute, formatBackendName } from '../format.js';
import { useEscapeLayer } from '../layout/escapeStack.js';
import { BACKEND_SWATCH } from '../settings/subscriptionList.js';
import { ModeChip } from './ModeChip.js';

interface SessionHeaderProps {
  session?: SessionMeta;
  status: SessionStatus;
  subscriptions: Subscription[];
  rightOpen: boolean;
  summaryDotClass: string;
  onModeChange: (mode: CoordinatorMode) => void;
  onReconnect: () => void;
  onToggleRight: () => void;
}

function CoordinatorDetails({
  coordinator,
  subscriptions,
}: {
  coordinator: Team['coordinator'];
  subscriptions: Subscription[];
}) {
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const triggerRef = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  const backend = formatBackendName(coordinator.backend);
  const subscriptionName = resolveCoordinatorSubscription(subscriptions, coordinator)?.name ?? coordinator.subscriptionId;
  const subscription = subscriptionName ?? 'Default';
  const label = [subscriptionName ?? backend, coordinator.model, coordinator.effort].join(' · ');

  useEscapeLayer(() => {
    if (detailsRef.current) detailsRef.current.open = false;
    setOpen(false);
    triggerRef.current?.focus();
  }, { enabled: open });

  return (
    <details
      ref={detailsRef}
      className="relative min-w-0 max-w-full"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary
        ref={triggerRef}
        aria-label={`Coordinator details: ${backend}, ${subscription}, ${coordinator.model}, ${coordinator.effort}`}
        title={label}
        className="flex min-w-0 cursor-pointer list-none items-center gap-1.5 rounded-full border border-line bg-panel2 px-2.5 py-[3px] text-[12px] text-text hover:border-accent [&::-webkit-details-marker]:hidden"
      >
        <span className={`h-[7px] w-[7px] shrink-0 rounded-full ${BACKEND_SWATCH[coordinator.backend]}`} aria-hidden="true" />
        <span data-testid="coordinator-pill" className="min-w-0 max-w-[220px] truncate" title={label}>{label}</span>
        <span aria-hidden="true" className="shrink-0 text-dim">▾</span>
      </summary>
      <dl className="absolute top-full left-0 z-30 mt-2 grid w-72 max-w-[calc(100cqw-2.25rem)] grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-[10px] border border-line2 bg-panel p-3 text-[12px] shadow-xl">
        <dt className="text-muted">Backend</dt>
        <dd>{backend}</dd>
        <dt className="text-muted">Subscription</dt>
        <dd className="wrap-anywhere">{subscription}</dd>
        <dt className="text-muted">Model</dt>
        <dd className="wrap-anywhere">{coordinator.model}</dd>
        <dt className="text-muted">Effort</dt>
        <dd>{coordinator.effort}</dd>
      </dl>
    </details>
  );
}

export function SessionHeader({
  session,
  status,
  subscriptions,
  rightOpen,
  summaryDotClass,
  onModeChange,
  onReconnect,
  onToggleRight,
}: SessionHeaderProps) {
  const title = session?.title || 'Session';
  const branch = session?.checkout.branch;
  const implementers = (session?.team.implementers ?? []).map((item) => {
    const name = subscriptions.find((sub) => sub.backend === item.backend && sub.id === item.subscriptionId)?.name;
    return { ...item, label: formatAccountRoute(item.backend, item.subscriptionId, name) };
  });
  const chain = implementers.map((item) => item.label).join(' → ');

  return (
    <header className="@container flex min-w-0 shrink-0 flex-col gap-2 border-b border-line px-[18px] py-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <h1 data-testid="session-title" title={title} className="min-w-[min(12rem,100%)] flex-1 truncate font-semibold text-text">
          {title}
        </h1>
        {branch && (
          <span
            data-testid="session-checkout"
            title={branch}
            className="inline-flex max-w-[min(15rem,100%)] shrink-0 items-center gap-1 rounded-full border border-line px-2.5 py-[3px] text-[12px] text-muted"
          >
            <span aria-hidden="true">⎇</span>
            <span className="min-w-0 truncate">{branch}</span>
          </span>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {session && (
          <>
            <CoordinatorDetails key={session.id} coordinator={session.team.coordinator} subscriptions={subscriptions} />
            <ModeChip session={session} disabled={status === 'starting'} onChange={onModeChange} />
            {implementers.length > 0 && (
              <span
                role="img"
                aria-label={`Implementer chain: ${chain}`}
                title={chain}
                className="inline-flex max-w-full flex-wrap items-center gap-1.5 rounded-full border border-line bg-panel2 px-2.5 py-[3px] text-[12px] text-text"
              >
                {implementers.map((item, idx) => (
                  <span
                    key={implementerRouteKey(item)}
                    aria-hidden="true"
                    title={item.subscriptionId ? implementerRouteKey(item) : undefined}
                    className="inline-flex min-w-0 items-center gap-1"
                  >
                    {idx > 0 && <span className="text-dim">→</span>}
                    <span className={`h-[7px] w-[7px] shrink-0 rounded-full ${BACKEND_SWATCH[item.backend]}`} />
                    <span className={item.subscriptionId ? 'truncate' : 'hidden @3xl:inline'}>{item.label}</span>
                  </span>
                ))}
              </span>
            )}
          </>
        )}
        {(status === 'disconnected' || status === 'error') && (
          <button
            type="button"
            onClick={onReconnect}
            className="shrink-0 rounded-[8px] border border-line2 bg-panel2 px-2.5 py-1 text-[12px] font-medium text-text hover:border-accent"
          >
            Reconnect
          </button>
        )}
        <button
          type="button"
          data-testid="toggle-right-panel"
          onClick={onToggleRight}
          aria-pressed={rightOpen}
          className={`ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] ${
            rightOpen ? 'border-accent/50 bg-panel2 text-text' : 'border-line text-muted hover:text-text'
          }`}
        >
          <span data-testid="summary-status-dot" className={`h-2 w-2 rounded-full ${summaryDotClass}`} aria-hidden="true" />
          <span>Summary</span>
        </button>
      </div>
    </header>
  );
}
