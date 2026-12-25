import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { implementerRouteKey } from '../../shared/implementerRoutes.js';
import type { LoggedEvent, Subscription, Team } from '../../shared/types.js';
import { buildTimeline, latestStageCalls } from '../chat/timeline.js';
import { formatAccountRoute } from '../format.js';
import { useAppStore, useSessionStageLinks, useSessionStageViews } from '../state/store.js';
import { useWorktreeStatus } from '../state/worktreeStatus.js';
import { Cost } from './Cost.js';
import { Files } from './Files.js';
import { Plan } from './Plan.js';
import { RawLog } from './RawLog.js';
import { StatusBanner } from './StatusBanner.js';
import { SummaryTiles } from './SummaryTiles.js';
import { Timeline } from './Timeline.js';
import {
  buildPanelTree,
  derivePanelStatus,
  formatElapsedLabel,
  isWorktreeMergedOrRemoved,
  mergeSessionStages,
} from './panelTree.js';
import { computeSessionTotals } from './sessionTotals.js';

export type ActivityTab = 'Timeline' | 'Plan' | 'Files' | 'Protocol';

export interface SessionPanelProps {
  sessionId: string | null;
  newSessionTeam?: Team | null;
  onClose: () => void;
  onViewDiff?: (stageId: string, title: string) => void;
  onJumpToApproval?: (requestId: string | null) => void;
  onJumpToStage?: (stageId: string) => void;
  onReconnect?: () => void;
}

const ACTIVITY_TABS: readonly ActivityTab[] = ['Timeline', 'Plan', 'Files', 'Protocol'];
const EMPTY_EVENTS: LoggedEvent[] = [];

const BACKEND_SWATCH: Partial<Record<string, string>> = {
  claude: 'bg-claude',
  opencode: 'bg-opencode',
  agy: 'bg-agy',
  deepseek: 'bg-deepseek',
  codex: 'bg-codex',
};

function EmptyTimelineState({
  hasSession,
  team,
  subscriptions,
}: {
  hasSession: boolean;
  team?: Team | null;
  subscriptions?: Subscription[];
}) {
  const routeLabel = ({ backend, subscriptionId }: Team['coordinator'] | Team['implementers'][number]) => {
    const name = subscriptions?.find((sub) => sub.backend === backend && sub.id === subscriptionId)?.name;
    return formatAccountRoute(backend, subscriptionId, name);
  };
  return (
    <div data-testid="panel-empty-state" className="space-y-3 px-3 py-3 text-[12px]">
      <div className="rounded-[10px] border border-line bg-panel2/40 px-3.5 py-3">
        <div className="font-semibold text-text">
          {hasSession ? 'Ready for your first prompt' : 'Start a session'}
        </div>
        <p className="mt-1 mb-0 text-[11.5px] leading-relaxed text-muted">
          {hasSession
            ? 'Send a prompt in chat to see coordinator planning, coder execution, and changed files here.'
            : 'Describe a task to start.'}
        </p>
      </div>

      {team && (
        <div
          data-testid="active-team-preview"
          className="rounded-[10px] border border-line bg-win/60 px-3.5 py-2.5"
        >
          <div className="mb-2 text-[10.5px] uppercase tracking-[0.06em] text-dim">
            Active team
          </div>
          <div className="space-y-1.5 text-[11.5px]">
            <div className="flex items-center gap-2">
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${BACKEND_SWATCH[team.coordinator.backend] ?? 'bg-dim'}`}
                aria-hidden="true"
              />
              <span className="font-semibold text-text" title={team.coordinator.subscriptionId ? implementerRouteKey(team.coordinator) : undefined}>
                {routeLabel(team.coordinator)}
              </span>
              <span className="rounded bg-panel2 px-1.5 py-0.5 text-[10px] text-muted">
                Coordinator
              </span>
              <span className="ml-auto truncate font-mono text-[10.5px] text-dim">
                {team.coordinator.model} · {team.coordinator.effort}
              </span>
            </div>

            {team.implementers.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                <span className="text-[11px] text-dim">Coders:</span>
                {team.implementers.map((impl, idx) => (
                  <span
                    key={implementerRouteKey(impl)}
                    title={impl.subscriptionId ? implementerRouteKey(impl) : undefined}
                    className="inline-flex items-center gap-1 rounded bg-panel2 px-1.5 py-0.5 text-[11px] text-text"
                  >
                    {idx > 0 && <span className="text-dim">→</span>}
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${BACKEND_SWATCH[impl.backend] ?? 'bg-dim'}`}
                      aria-hidden="true"
                    />
                    <span>{routeLabel(impl)}</span>
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function SessionPanel({
  sessionId,
  newSessionTeam,
  onClose,
  onViewDiff,
  onJumpToApproval,
  onJumpToStage,
  onReconnect,
}: SessionPanelProps) {
  const [activeTab, setActiveTab] = useState<ActivityTab>('Timeline');
  const [costOpen, setCostOpen] = useState(false);
  const panelId = useId();
  const tabRefs = useRef<Partial<Record<ActivityTab, HTMLButtonElement | null>>>({});
  const session = useAppStore((state) => (sessionId ? state.sessions[sessionId] : undefined));
  const historyStatus = useAppStore((state) => sessionId ? state.historyStatus[sessionId] : undefined);
  const activity = useAppStore((state) => (sessionId ? state.activityBySession[sessionId] : undefined));
  const events = useAppStore((state) =>
    sessionId ? (state.eventsBySession[sessionId] ?? EMPTY_EVENTS) : EMPTY_EVENTS,
  );
  const stagesById = useSessionStageViews(sessionId ?? null);
  const stageIdByToolCall = useSessionStageLinks(sessionId ?? null);
  const worktreeResult = useAppStore((state) =>
    sessionId ? state.worktreeResultBySession[sessionId] : undefined,
  );
  const quota = useAppStore((state) => state.quota);
  const settings = useAppStore((state) => state.settings);
  const items = useMemo(() => buildTimeline(events), [events]);
  const stageCalls = useMemo(() => latestStageCalls(items, stageIdByToolCall), [items, stageIdByToolCall]);

  const stages = useMemo(
    () => mergeSessionStages(activity, stagesById, Object.keys(stagesById)),
    [activity, stagesById],
  );
  const worktreeSessionId = session?.status === 'idle' && session.checkout.kind === 'worktree' &&
      !stages.some((stage) => stage.status === 'running') && !isWorktreeMergedOrRemoved(events, worktreeResult)
    ? session.id : null;
  const stageRevision = useMemo(() => JSON.stringify(stages.map((stage) => [
    stage.id, stage.status, stage.updatedAt, stage.published, stage.disposition, stage.rounds.length,
  ])), [stages]);
  const worktreeStatus = useWorktreeStatus(worktreeSessionId, stageRevision);

  const panelStatus = useMemo(
    () =>
      derivePanelStatus({
        session,
        events,
        items,
        activity,
        stagesById,
        stageIdByToolCall,
        worktreeResult,
        worktreeStatus,
      }),
    [session, events, items, activity, stagesById, stageIdByToolCall, worktreeResult, worktreeStatus],
  );

  const promptNodes = useMemo(
    () =>
      buildPanelTree({
        session,
        events,
        items,
        activity,
        stagesById,
        stageIdByToolCall,
        worktreeResult,
      }),
    [session, events, items, activity, stagesById, stageIdByToolCall, worktreeResult],
  );

  const files = activity?.files ?? [];
  const plan = activity?.plan ?? null;
  const totals = useMemo(() => computeSessionTotals(activity, stages, plan, stageCalls), [activity, stages, plan, stageCalls]);
  const coordinatorBackend = session?.team.coordinator.backend;
  const elapsedLabel = formatElapsedLabel(session, promptNodes.length > 0);
  const previewTeam = session?.team ?? (sessionId || newSessionTeam === undefined ? settings?.lastTeam ?? null : newSessionTeam);

  const handleReconnect = onReconnect ?? (sessionId
    ? () => {
        const { clearViewError, sendCommand } = useAppStore.getState();
        clearViewError(sessionId);
        sendCommand({ type: 'session.open', sessionId }, sessionId);
      }
    : undefined);

  const tabLabel = (tab: ActivityTab): string => {
    if (tab === 'Files' && files.length > 0) {
      return `Files · ${totals.fileCount}`;
    }
    return tab;
  };

  const tabId = (tab: ActivityTab): string => `${panelId}-${tab.toLowerCase()}`;

  const openTab = (tab: ActivityTab): void => {
    setActiveTab(tab);
    tabRefs.current[tab]?.focus();
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const index = ACTIVITY_TABS.indexOf(activeTab);
    const count = ACTIVITY_TABS.length;
    let next: ActivityTab | undefined;
    switch (event.key) {
      case 'ArrowLeft': next = ACTIVITY_TABS[(index + count - 1) % count]; break;
      case 'ArrowRight': next = ACTIVITY_TABS[(index + 1) % count]; break;
      case 'Home': next = ACTIVITY_TABS[0]; break;
      case 'End': next = ACTIVITY_TABS[count - 1]; break;
      default: return;
    }
    event.preventDefault();
    if (next) openTab(next);
  };

  return (
    <aside
      data-testid="session-panel"
      className="flex h-full w-full min-w-0 flex-col border-l border-line bg-panel"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 px-4 pt-3.5 pb-1 text-[13px] font-semibold">
        <span>Session Summary</span>
        <div className="flex items-center gap-2">
          <span className="rounded-full border border-line bg-panel2 px-2 py-0.5 text-[11px] font-normal text-muted">
            {elapsedLabel}
          </span>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close panel"
            title="Close panel"
            className="inline-flex h-6 w-6 items-center justify-center rounded-[6px] text-[14px] text-muted hover:bg-panel2 hover:text-text"
          >
            ×
          </button>
        </div>
      </div>

      {!historyStatus && <StatusBanner
        status={panelStatus}
        onJumpToApproval={onJumpToApproval}
        onReconnect={handleReconnect}
        onOpenProtocol={() => openTab('Protocol')}
      />}

      {(promptNodes.length > 0 || totals.tasksTotal > 0 || stages.length > 0) && (
        <SummaryTiles totals={totals} onOpenCost={() => setCostOpen(true)} onOpenPlan={() => openTab('Plan')} />
      )}

      <div
        role="tablist"
        aria-label="Session summary"
        onKeyDown={handleTabKeyDown}
        className="mt-2 flex shrink-0 gap-1 border-b border-line px-3"
      >
        {ACTIVITY_TABS.map((tab) => {
          const selected = tab === activeTab;
          return (
            <button
              key={tab}
              ref={(node) => { tabRefs.current[tab] = node; }}
              type="button"
              role="tab"
              id={tabId(tab)}
              aria-selected={selected}
              aria-controls={panelId}
              tabIndex={selected ? 0 : -1}
              onClick={() => setActiveTab(tab)}
              className={`px-2 py-2 text-[12px] font-medium whitespace-nowrap ${
                selected ? 'border-b-2 border-accent text-text' : 'text-muted hover:text-text'
              }`}
            >
              {tabLabel(tab)}
            </button>
          );
        })}
      </div>

      <div
        role="tabpanel"
        id={panelId}
        aria-labelledby={tabId(activeTab)}
        tabIndex={0}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto"
      >
        {activeTab === 'Timeline' ? (
          historyStatus ? (
            <p role="status" className="p-4 text-[13px] text-muted">
              {historyStatus === 'loading' ? 'Syncing activity…' : 'Could not load the full activity.'}
            </p>
          ) : !sessionId || promptNodes.length === 0 ? (
            <EmptyTimelineState hasSession={Boolean(sessionId)} team={previewTeam} subscriptions={settings?.subscriptions} />
          ) : (
            <Timeline
              nodes={promptNodes}
              onViewDiff={onViewDiff}
              onJumpToApproval={onJumpToApproval}
            />
          )
        ) : activeTab === 'Plan' ? (
          <Plan plan={plan} stages={stages} calls={stageCalls} onJumpToStage={onJumpToStage} />
        ) : activeTab === 'Files' ? (
          <Files
            files={files}
            stages={stages}
            coordinatorBackend={coordinatorBackend}
            onOpenStageDiff={onViewDiff}
          />
        ) : (
          <RawLog events={events} />
        )}
      </div>

      <Cost
        lines={activity?.cost ?? []}
        quota={quota}
        team={previewTeam ?? undefined}
        fileCount={totals.fileCount}
        expanded={costOpen}
        onToggle={() => setCostOpen((prev) => !prev)}
      />
    </aside>
  );
}
