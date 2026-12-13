import { useEffect } from 'react';
import { implementerRouteKey } from '../../shared/implementerRoutes.js';
import {
  type Backend,
  type RoundStatus,
  type RoundView,
} from '../../shared/types.js';
import { formatAccountRoute } from '../format.js';
import { RoundNotes } from './RoundNotes.js';
import { StageLogs } from './StageLogs.js';
import { formatRoundCost, presentStage, roundProviderStatus, unexpectedRoundModels } from './stagePresentation.js';
import { useAppStore } from '../state/store.js';
import { resolveStageId, type StageCallMeta } from './timeline.js';
import { WorkspaceActions } from './WorkspaceActions.js';

export interface StageCardProps {
  sessionId: string;
  stageId: string | null;
  toolCallId?: string;
  callMeta?: StageCallMeta;
  onViewDiff?: (stageId: string, title: string) => void;
}

const BACKEND_SWATCH: Partial<Record<Backend | string, string>> = {
  claude: 'bg-claude',
  opencode: 'bg-opencode',
  agy: 'bg-agy',
  deepseek: 'bg-deepseek',
  codex: 'bg-codex',
};

const STAGE_BADGE_STYLE: Record<ReturnType<typeof presentStage>['status'], string> = {
  awaiting: 'bg-dim/15 text-muted',
  stopped: 'bg-warn/15 text-warn',
  unapplied: 'bg-dim/15 text-muted',
  running: 'bg-accent/15 text-accent',
  applied: 'bg-ok/15 text-ok',
  quota: 'bg-warn/15 text-warn',
  failed: 'bg-err/15 text-err',
  foreign: 'bg-err/15 text-err',
  interrupted: 'bg-warn/15 text-warn',
  'not ready': 'bg-err/15 text-err',
  kept: 'bg-warn/15 text-warn',
  discarded: 'bg-dim/15 text-muted',
};

const ROUND_BADGE_STYLE: Record<RoundStatus, string> = {
  running: 'bg-accent/15 text-accent',
  ok: 'bg-ok/15 text-ok',
  quota: 'bg-warn/15 text-warn',
  failed: 'bg-err/15 text-err',
  foreign: 'bg-err/15 text-err',
  interrupted: 'bg-warn/15 text-warn',
};

function swatchForBackend(backend: string | undefined): string {
  return (backend ? BACKEND_SWATCH[backend] : undefined) ?? 'bg-dim';
}

function formatDuration(startedAt: string | null, endedAt: string | null): string | null {
  if (!startedAt || !endedAt) {
    return null;
  }
  const start = Date.parse(startedAt);
  const end = Date.parse(endedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    return null;
  }
  const secs = Math.round((end - start) / 1000);
  if (secs < 60) {
    return `${secs}s`;
  }
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}:${String(rem).padStart(2, '0')}`;
}

function formatEffort(round: RoundView): string {
  const { requested, applied, limit, clamped } = round.effort;
  if (clamped && applied) {
    return limit ? `${requested} → ${applied} (limit ${limit})` : `${requested} → ${applied} (limit)`;
  }
  if (applied) {
    return applied;
  }
  return requested || '';
}

function StageRound({ round, showActualModel = true }: { round: RoundView; showActualModel?: boolean }) {
  const effortLabel = formatEffort(round);
  const duration = formatDuration(round.startedAt, round.endedAt);
  const provider = roundProviderStatus(round);
  const cost = formatRoundCost(round);
  const actualModels = showActualModel ? unexpectedRoundModels(round) : null;
  return (
    <div className="space-y-1">
      <div
        data-over-limit={round.overLimit ? 'true' : 'false'}
        className={`flex flex-wrap items-center gap-2 rounded-[8px] px-2 py-1 ${
          round.overLimit ? 'border border-err/50 bg-err/12 text-err' : ''
        }`}
      >
        <span
          className={`rounded-full px-1.5 py-0.5 text-[11px] font-semibold ${ROUND_BADGE_STYLE[round.status]}`}
        >
          {round.status === 'running' ? '●' : round.status}
        </span>
        <span className="text-text">round {round.n}</span>
        <span className="inline-flex items-center gap-1 text-text" title={round.subscriptionId ? implementerRouteKey(round) : undefined}>
          <span className={`h-1.5 w-1.5 rounded-full ${swatchForBackend(round.backend)}`} />
          <span>{round.subscriptionId ? formatAccountRoute(round.backend, round.subscriptionId, round.accountName) : round.backend}</span>
        </span>
        {round.model && <span className="font-mono text-[12px]">{round.model}</span>}
        {effortLabel && <span className="font-mono text-[11.5px]">{effortLabel}</span>}
        {round.overLimit && (
          <span className="rounded-full bg-err/20 px-1.5 py-0.5 text-[10.5px] font-semibold text-err">
            over limit
          </span>
        )}
        {round.score !== null && <span className="text-[11.5px] text-dim">score {round.score}</span>}
        <span className="flex-1" />
        {cost && <span className="font-mono text-[11.5px] text-muted">{cost}</span>}
        {round.tokens && <span className="font-mono text-[11px] text-dim">{round.tokens}</span>}
        {duration && <span className="font-mono text-[11px] text-dim">{duration}</span>}
      </div>
      {actualModels && <div className="px-2 text-[11px] text-dim">Ran {actualModels}</div>}
      {provider && <div className="px-2 text-[11px] text-dim">{provider}</div>}
      <RoundNotes notes={round.notes} />
      {round.fallbacks.map((fb, idx) => (
        <div key={idx} className="pl-3 font-mono text-[11.5px] text-warn">
          {fb}
        </div>
      ))}
    </div>
  );
}

export function StageCard({ sessionId, stageId, toolCallId, callMeta, onViewDiff }: StageCardProps) {
  const mappedStageId = useAppStore((state) =>
    (toolCallId ? state.stageIdByToolCall[sessionId]?.[toolCallId] : undefined) ?? null,
  );
  const isNoRound = stageId === 'none';
  const resolvedStageId = resolveStageId(stageId, mappedStageId);
  const stage = useAppStore((state) => {
    if (!resolvedStageId) return undefined;
    if (state.stageSessionById[resolvedStageId] === sessionId) return state.stagesById[resolvedStageId];
    return state.activityBySession[sessionId]?.stages.find(({ id }) => id === resolvedStageId);
  });
  const loadStage = useAppStore((state) => state.loadStage);

  useEffect(() => {
    if (!resolvedStageId || stage) {
      return;
    }
    void loadStage(resolvedStageId, sessionId);
  }, [loadStage, resolvedStageId, sessionId, stage]);

  const presentation = presentStage(stage, isNoRound ? 'none' : resolvedStageId, callMeta);
  const {
    rounds, beforeResume, status, title, notice, skipped, fallbackNotices, nextAction, toolStopped, files,
  } = presentation;
  const latestRound = rounds.at(-1);
  const totalAdded = files.reduce((sum, file) => sum + file.added, 0);
  const totalRemoved = files.reduce((sum, file) => sum + file.removed, 0);
  const canViewDiff = onViewDiff && stage && presentation.canViewDiff &&
    (files.length > 0 || (status !== 'running' && !stage.workspaceKept));

  return (
    <div
      data-testid={toolCallId ? `stage-card-${toolCallId}` : `stage-card-record-${resolvedStageId}`}
      data-stage-id={resolvedStageId ?? undefined}
      tabIndex={resolvedStageId ? -1 : undefined}
      role="group"
      aria-label={title}
      className="overflow-hidden rounded-[12px] border border-line2 bg-panel focus:outline-2 focus:-outline-offset-2 focus:outline-accent"
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2 text-[13px]">
        <span
          className={`h-2 w-2 shrink-0 rounded-full ${swatchForBackend(latestRound?.backend)}`}
          aria-hidden="true"
        />
        <span className="min-w-0 truncate font-semibold text-text">{title}</span>
        <span className="flex-1" />
        <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${STAGE_BADGE_STYLE[status]}`}>
          {status === 'running' && latestRound?.status === 'running'
            ? `round ${latestRound.n} running`
            : presentation.statusLabel}
        </span>
        {toolStopped && <span className="text-[11px] text-warn">Tool stopped</span>}
        {stage && <StageLogs key={`${sessionId}:${stage.id}`} sessionId={sessionId} stage={stage} />}
        {canViewDiff && (
          <button
            type="button"
            onClick={() => onViewDiff(stage.id, stage.title)}
            className="rounded-[8px] border border-line2 bg-panel2 px-2.5 py-0.5 text-[12px] font-medium text-text hover:border-accent"
          >
            {stage.workspaceKept ? 'View stage diff' : 'View diff'}
          </button>
        )}
      </div>

      <div className="space-y-1.5 px-3 py-2 text-[12.5px] text-muted">
        {rounds.map((round) => (
          <StageRound key={round.n} round={round} showActualModel={round !== latestRound || status !== 'foreign'} />
        ))}
        {beforeResume.length > 0 && (
          <section aria-label="Before this resume" className="space-y-1 border-t border-line pt-1.5">
            <h3 className="px-2 text-[11px] text-dim">Before this resume</h3>
            {beforeResume.map((round) => <StageRound key={round.n} round={round} />)}
          </section>
        )}
        {[...skipped, ...fallbackNotices].map((line) => (
          <div key={line} className="px-2 text-[12px] text-muted">{line}</div>
        ))}

        {files.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-t border-line/70 pt-1.5 text-[12px]">
            <span>{files.length} {stage?.workspaceKept ? 'stage ' : ''}{files.length === 1 ? 'file' : 'files'}</span>
            <span className="font-mono text-ok">+{totalAdded}</span>
            <span className="font-mono text-err">−{totalRemoved}</span>
          </div>
        )}
        {notice && <p className="px-2 text-[12px] text-muted">{notice}</p>}
        {nextAction && <code className="block break-all px-2 text-[11px] text-text">{nextAction}</code>}
        {stage && resolvedStageId && <WorkspaceActions key={resolvedStageId} sessionId={sessionId} stage={stage} />}
      </div>
    </div>
  );
}
