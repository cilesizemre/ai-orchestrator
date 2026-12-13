import { stageCommands } from '../../server/impl/stageCommands.js';
import { isSubscriptionId } from '../../shared/subscriptions.js';
import { stageIsApplied, type RoundView, type SkippedPick, type StageStatus, type StageView } from '../../shared/types.js';
import { formatAccountRoute, formatLocalTime, formatUsd } from '../format.js';
import type { StageCallMeta } from './timeline.js';

type PresentationStatus = Exclude<StageStatus, 'ok'> | 'applied' | 'unapplied' | 'stopped' | 'awaiting';

const STATUS_LABEL: Record<PresentationStatus, string> = {
  running: 'Running',
  applied: 'Applied',
  unapplied: 'Completed',
  quota: 'Quota',
  failed: 'Failed',
  foreign: 'Untrusted model',
  interrupted: 'Interrupted',
  'not ready': 'Not ready',
  kept: 'Kept for review',
  discarded: 'Discarded',
  stopped: 'Stopped',
  awaiting: 'Awaiting stage record',
};

function actorName(route?: Pick<SkippedPick, 'backend' | 'model' | 'subscriptionId' | 'accountName'>, includeId = false): string {
  if (!route?.backend) return 'The implementer';
  const { backend, model, subscriptionId, accountName } = route;
  const name = formatAccountRoute(backend, subscriptionId, accountName);
  const detail = [model, includeId && subscriptionId && accountName ? `${backend}@${subscriptionId}` : ''].filter(Boolean).join(', ');
  return detail ? `${name} (${detail})` : name;
}

function missingCredentials(backend?: string): string {
  return backend === 'deepseek' ? 'has no API key' : 'is missing sign-in credentials';
}

export function formatSkippedPick(skip: SkippedPick): string {
  const actor = actorName(skip, true);
  const detail = skip.detail?.replace(
    /(\bresets?\s+)(\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:?\d\d))/gi,
    (_, prefix: string, date: string) => `${prefix}${formatLocalTime(date)}`,
  ).replace(/^quota:\s*exhausted[, ]*/i, '');
  const reason = ({
    quota: 'hit its quota',
    precheck_quota: 'was out of quota',
    not_ready: 'was unavailable',
    precheck_failed: 'failed its readiness check',
    resolve_failed: 'could not select the requested model',
    effort_unverifiable: 'could not verify its effort',
    no_variant_within_limit: 'had no model variant within the effort limit',
  } as Record<string, string>)[skip.reason];
  if (skip.reason === 'credentials_missing') {
    return `${actor} was skipped because it ${missingCredentials(skip.backend)}.`;
  }
  return `${actor} ${reason ?? 'was skipped'}${detail ? ` — ${detail.trim()}` : ''}.`;
}

export function roundProviderStatus(round: Pick<RoundView, 'status' | 'providerStatus'>): string | null {
  if (round.providerStatus === round.status || round.status === 'running' || round.status === 'interrupted') return null;
  switch (round.providerStatus) {
    case 'ok': return 'Provider reported success';
    case 'failed': return 'Provider reported an error';
    case 'quota': return 'Provider reported a quota limit';
    default: return null;
  }
}

export function formatRoundCost(round: Pick<RoundView, 'costUsd' | 'costBasis' | 'costLowerBound'>): string | null {
  if (round.costUsd === null) return null;
  const amount = `${round.costLowerBound ? '≥ ' : ''}${formatUsd(round.costUsd)}`;
  return round.costBasis === 'api_equivalent_not_billed' ? `${amount} (API equivalent, not billed)` : amount;
}

export function unexpectedRoundModels(round: RoundView | undefined): string | null {
  if (round?.status !== 'foreign') return null;
  const models = round.actualModels?.trim();
  return models && models.toLowerCase() !== 'unconfirmed' ? models : null;
}

function callSkippedPicks(call: StageCallMeta | undefined): SkippedPick[] {
  const output = call?.output.split(/\r?\n/) ?? [];
  return (call?.fallbacks ?? []).flatMap((line) => {
    const match = /^fallback: (\S+) (?:(.+?) )??(not ready|precheck quota|precheck failed|resolve failed|out of quota|quota)(?:\s|$)/.exec(line);
    if (!match) return [];
    const [, target = '', model = '', status] = match;
    const [backend = '', id, extra] = target.split('@');
    const subscriptionId = extra === undefined && isSubscriptionId(id) ? id : undefined;
    const reason = {
      'precheck quota': 'precheck_quota',
      'precheck failed': 'precheck_failed',
      'resolve failed': 'resolve_failed',
      'out of quota': 'precheck_quota',
      quota: 'quota',
    }[status ?? ''] ?? (/credentials missing|\(exit 4\)/.test(line) ? 'credentials_missing' : 'not_ready');
    const index = output.findIndex((part) => part.trim() === line);
    const nextLine = index >= 0 ? output[index + 1] : undefined;
    const detail = nextLine?.match(/^[ \t]+(quota:[^\r\n]+)$/)?.[1] ?? null;
    return [{ backend: subscriptionId ? backend : target, model, reason, detail,
      ...(subscriptionId ? { subscriptionId } : {}),
    }];
  });
}

function stageNotice(
  status: PresentationStatus,
  stage: StageView | undefined,
  call: StageCallMeta | undefined,
  round: RoundView | undefined,
  skipped: SkippedPick[],
): string | null {
  const route = round?.backend ? round : skipped[0];
  const backend = route?.backend;
  const actor = actorName(route);
  const reason = stage?.reason ?? call?.output.match(/^reason:[ \t]*(\S+)/m)?.[1];
  const code = stage?.exitCode ?? call?.exitCode;
  const recover = stage?.nextAction?.endsWith(' recover');
  if (recover && (status === 'kept' || status === 'interrupted' || status === 'foreign')) {
    return `${actor} has an unfinished publish that needs recovery.`;
  }
  switch (status) {
    case 'applied':
    case 'running':
    case 'awaiting':
    case 'stopped':
      return null;
    case 'unapplied':
      return `${actor} finished without applying changes to the repo.`;
    case 'quota':
      return 'Every implementer pick hit its quota.';
    case 'foreign': {
      const models = unexpectedRoundModels(round);
      if (stage?.resolved === 'workspace publish' && stage.disposition === 'published') {
        return `${actor} ran an unexpected model. You published its workspace.`;
      }
      return models
        ? `${formatAccountRoute(backend ?? '', route?.subscriptionId, route?.accountName)} ran ${models} instead of ${round?.model || 'the selected model'}, so its work was held aside.`
        : `${actor} ran an unexpected model, so its work was held aside.`;
    }
    case 'interrupted':
      if (stage?.resolved === 'workspace publish' && stage.disposition === 'published') {
        return `${actor} was interrupted before the stage finished. You published its workspace.`;
      }
      return `${actor} was interrupted before the stage finished.`;
    case 'kept':
      if (stage?.disposition === 'refused') {
        return `impl kept ${actor === 'The implementer' ? 'the implementer' : actor}’s work aside because it could not finalize the workspace.`;
      }
      if (round?.notes?.some((line) => line.includes('the repo changed during the round'))) {
        return `impl kept ${actor}’s work aside because the repo changed during the round.`;
      }
      return `impl kept ${actor === 'The implementer' ? 'the implementer' : actor}’s work aside for review.`;
    case 'discarded':
      return `impl discarded ${actor === 'The implementer' ? 'the implementer' : actor}’s work from the private workspace.`;
    case 'not ready':
      if (skipped.length > 0) return null;
      return reason === 'credentials_missing' || code === 4
        ? `${actor} ${missingCredentials(backend)}.`
        : 'No implementer pick could run.';
    case 'failed':
      if (reason === 'child_incomplete') return `${actor} exited without a complete result.`;
      if (reason === 'resume_mismatch') return `${actor} could not continue the previous session.`;
      if (reason === 'credentials_missing' || code === 4) return `${actor} ${missingCredentials(backend)}.`;
      if (reason === 'workspace_setup_failed') return 'impl could not prepare the private workspace.';
      if (reason === 'child_failed' || code === 5 || round) return `${actor} exited with an error.`;
      if (reason === 'lock_held' || code === 7) return 'Another impl run holds the repo lock.';
      if (code === 2) return 'impl could not start with the supplied command or tools.';
      if (code === 3) return 'impl could not start because the repo is outside the allowed roots.';
      if (code === 8) return 'impl could not use the requested backend with this team.';
      return 'The impl command failed before a stage result was recorded.';
  }
}

function callStatus(call?: StageCallMeta): PresentationStatus {
  if (call?.status === 'stopped') return 'stopped';
  const reason = call?.output.match(/^reason:[ \t]*(\S+)/m)?.[1];
  if (reason === 'workspace_kept' || (call?.exitCode === 9 &&
    /keeps the private workspace|has an unfinished publish/i.test(call.output))) return 'kept';
  if (reason === 'workspace_discarded') return 'discarded';
  if (reason === 'interrupted' || call?.exitCode === 129 || call?.exitCode === 130 || call?.exitCode === 143) {
    return 'interrupted';
  }
  if (reason === 'all_quota' || call?.statusLine === 'quota') return 'quota';
  if (call?.statusLine === 'not ready') return 'not ready';
  if (reason === 'foreign_model' || call?.exitCode === 6) return 'foreign';
  if (call?.status === 'failed' || call?.exitCode) return 'failed';
  return call?.status === 'completed' ? 'awaiting' : 'running';
}

function precedesCall(at: string | null | undefined, callStartedAt: number): boolean {
  const time = Date.parse(at ?? '');
  return time < (time % 1000 === 0 ? Math.floor(callStartedAt / 1000) * 1000 : callStartedAt);
}

export function presentStage(stage: StageView | undefined, stageId: string | null, call?: StageCallMeta) {
  const rounds = stage?.rounds ?? [];
  const callStartedAt = Date.parse(call?.startedAt ?? '');
  const resume = stageCommands(call?.command ?? null).some((command) =>
    command.action === 'resume' && (!stageId || command.stageId === stageId),
  );
  const beforeResume = resume ? rounds.filter((round) => precedesCall(round.startedAt ?? round.endedAt, callStartedAt)) : [];
  const currentRounds = beforeResume.length === 0 ? rounds : rounds.filter((round) => !beforeResume.includes(round));
  const historicalRoundsOnly = beforeResume.length > 0 && currentRounds.length === 0;
  const hasNewSummary = Number.isFinite(Date.parse(stage?.updatedAt ?? '')) &&
    !precedesCall(stage?.updatedAt, callStartedAt);
  const fallbackStatus = callStatus(call);
  const keptWorkspace = resume && fallbackStatus === 'kept' && stage?.workspaceKept ? stage : undefined;
  const currentStage =
    !historicalRoundsOnly || stage?.status === 'running' || hasNewSummary ? stage : undefined;
  const status = currentStage?.status === 'ok'
    ? stageIsApplied(currentStage) ? 'applied' : 'unapplied'
    : currentStage?.status ?? fallbackStatus;
  const skipped = currentStage?.skipped ?? callSkippedPicks(call);
  const round = currentRounds.at(-1);
  const notice = stageNotice(
    status, currentStage ?? keptWorkspace, call, round ?? (keptWorkspace ? beforeResume.at(-1) : undefined), skipped,
  );
  const knownId = stageId === 'none' ? null : stageId;
  return {
    title: stage?.title || (rounds.length === 0 ? call?.promptHeading : null) || (knownId ? `Stage ${knownId}` : 'Stage'),
    status,
    statusLabel: STATUS_LABEL[status],
    toolStopped: call?.status === 'stopped' && status !== 'stopped',
    canViewDiff: currentStage !== undefined && !historicalRoundsOnly,
    files: historicalRoundsOnly ? [] : currentStage?.files ?? [],
    rounds: currentRounds,
    beforeResume,
    notice,
    skipped: [...new Set(skipped.map(formatSkippedPick))],
    fallbackNotices: currentStage ? [] : (call?.fallbacks ?? [])
      .filter(() => skipped.length === 0)
      .map((line) => line.replace(/^fallback:\s*/i, '').trim()),
    nextAction: (currentStage ?? keptWorkspace)?.nextAction ?? null,
  };
}
