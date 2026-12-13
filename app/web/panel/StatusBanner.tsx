import type { PanelStatus } from './panelTree.js';

export interface StatusBannerProps {
  status: PanelStatus;
  onJumpToApproval?: (requestId: string | null) => void;
  onReconnect?: () => void;
  onOpenProtocol?: () => void;
}

export function StatusBanner({
  status,
  onJumpToApproval,
  onReconnect,
  onOpenProtocol,
}: StatusBannerProps) {
  if (status.kind === 'approval') {
    return (
      <div
        data-testid="status-banner"
        data-status="approval"
        className="mx-3 mt-2.5 shrink-0 rounded-[10px] border border-warn/50 bg-warn/10 px-3 py-2.5 text-[12px]"
      >
        <div className="flex items-center gap-2 font-semibold text-warn">
          <span className="h-2 w-2 shrink-0 rounded-full bg-warn" aria-hidden="true" />
          <span>{status.title}</span>
        </div>
        {status.subtitle && (
          <div className="mt-1 font-medium text-text">{status.subtitle}</div>
        )}
        {status.detail && (
          <div className="mt-0.5 truncate font-mono text-[11px] text-muted" title={status.detail}>
            {status.detail}
          </div>
        )}
        {onJumpToApproval && (
          <button
            type="button"
            onClick={() => onJumpToApproval(status.pendingPermissionId)}
            className="mt-2 inline-flex items-center gap-1 rounded-[7px] bg-warn px-2.5 py-1 text-[11.5px] font-semibold text-win transition-opacity hover:opacity-90"
          >
            Jump to approval →
          </button>
        )}
      </div>
    );
  }

  if (status.kind === 'attention') {
    return (
      <div
        data-testid="status-banner"
        data-status="attention"
        className="mx-3 mt-2.5 shrink-0 rounded-[10px] border border-err/50 bg-err/12 px-3 py-2.5 text-[12px]"
      >
        <div className="flex items-center gap-2 font-semibold text-err">
          <span className="h-2 w-2 shrink-0 rounded-full bg-err" aria-hidden="true" />
          <span>{status.title}</span>
        </div>
        {status.subtitle && (
          <div className="mt-1 break-words text-text">{status.subtitle}</div>
        )}
        {status.warnings.length > 0 && (
          <div
            data-testid="activity-warnings"
            className="mt-1.5 space-y-1 text-[11.5px] text-err"
          >
            {status.warnings.map((warning, idx) => (
              <div key={idx}>{warning}</div>
            ))}
          </div>
        )}
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {status.canReconnect && onReconnect && (
            <button
              type="button"
              onClick={onReconnect}
              className="rounded-[7px] border border-err/50 bg-panel2 px-2.5 py-1 text-[11.5px] font-medium text-text hover:border-accent"
            >
              Reconnect
            </button>
          )}
          {onOpenProtocol && (
            <button
              type="button"
              onClick={onOpenProtocol}
              className="rounded-[7px] border border-line2 bg-panel2 px-2.5 py-1 text-[11.5px] font-medium text-muted hover:text-text"
            >
              Open Protocol →
            </button>
          )}
        </div>
      </div>
    );
  }

  if (status.kind === 'working') {
    return (
      <div
        data-testid="status-banner"
        data-status="working"
        className="mx-3 mt-2.5 shrink-0 rounded-[10px] border border-accent/40 bg-accent/10 px-3 py-2 text-[12px]"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-2 font-semibold text-accent">
            <span className="h-2 w-2 shrink-0 rounded-full bg-accent" aria-hidden="true" />
            <span>{status.title}</span>
          </span>
          <span className="text-[11px] text-dim">No action needed</span>
        </div>
        {status.subtitle && (
          <div className="mt-1 truncate font-medium text-text" title={status.subtitle}>
            {status.subtitle}
          </div>
        )}
        {status.detail && (
          <div className="mt-0.5 truncate text-[11px] text-muted">{status.detail}</div>
        )}
      </div>
    );
  }

  if (status.kind === 'ready') {
    return (
      <div
        data-testid="status-banner"
        data-status="ready"
        className="mx-3 mt-2.5 shrink-0 rounded-[10px] border border-ok/40 bg-ok/10 px-3 py-2 text-[12px]"
      >
        <div className="flex items-center gap-2 font-semibold text-ok">
          <span aria-hidden="true">✓</span>
          <span>{status.title}</span>
        </div>
        {status.subtitle && (
          <div className="mt-1 truncate text-text" title={status.subtitle}>
            {status.subtitle}
          </div>
        )}
        {status.mergeReminder && (
          <div className="mt-0.5 truncate font-mono text-[11px] text-muted" title={status.mergeReminder}>
            ⎇ {status.mergeReminder}
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      data-testid="status-banner"
      data-status="empty"
      className="mx-3 mt-2.5 shrink-0 rounded-[10px] border border-line bg-panel2/50 px-3 py-2 text-[12px]"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-2 font-medium text-text">
          <span className="h-2 w-2 shrink-0 rounded-full bg-dim" aria-hidden="true" />
          <span>{status.title}</span>
        </span>
        {status.subtitle && <span className="text-[11px] text-dim">{status.subtitle}</span>}
      </div>
    </div>
  );
}
