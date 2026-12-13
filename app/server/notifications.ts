import type { ServerEvent } from '../shared/protocol.js';
import { stageIsApplied } from '../shared/types.js';
import type {
  LoggedEvent,
  NotificationKind,
  NotificationSettings,
  NotificationWhen,
  SessionMeta,
  SessionStatus,
  StageView,
} from '../shared/types.js';
import { extractUpdateOutputText } from './impl/stageCommands.js';
import { finalStageKey } from './impl/stageLifecycle.js';

export interface NotifyPayload {
  kind: NotificationKind;
  title: string;
  body: string;
  sessionId?: string;
  when: NotificationWhen;
  sound: boolean;
  bypassFocusCheck?: boolean;
}

export interface NotificationTracker {
  evaluate(event: ServerEvent, settings: NotificationSettings): NotifyPayload | null;
  getActiveSessionCount(): number;
}

const ACTIVE_SESSION_STATUSES = new Set<SessionStatus>(['starting', 'running', 'waiting']);
const ALL_PICKS_OUT_OF_QUOTA = 'All picks are out of quota';
const NO_ROUND_QUOTA_SUMMARY = /^stage_id: none\r?\nstatus: quota\r?\nreason: all_quota\r?$/m;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stageNotification(stage: StageView): { kind: 'stageFinished' | 'stageNeedsYou'; title: string } | null {
  switch (stage.status) {
    case 'ok':
      return stageIsApplied(stage) ? { kind: 'stageFinished', title: 'Stage ok' } : null;
    case 'kept':
      return { kind: 'stageNeedsYou', title: 'Stage kept aside' };
    case 'foreign':
      return { kind: 'stageNeedsYou', title: 'Stage used a different model' };
    case 'quota':
      return stage.reason === 'all_quota' ? { kind: 'stageNeedsYou', title: ALL_PICKS_OUT_OF_QUOTA } : null;
    case 'failed':
    case 'interrupted':
    case 'not ready':
      return { kind: 'stageNeedsYou', title: `Stage ${stage.status}` };
    case 'discarded':
    case 'running':
      return null;
  }
}

function noRoundQuotaToolCallId({ dir, kind, payload }: LoggedEvent): string | null {
  if (dir !== 'in' || kind !== 'session/update' || !isRecord(payload) || !isRecord(payload.params)) return null;
  const update = payload.params.update;
  if (!isRecord(update) || (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') ||
    (update.status !== 'completed' && update.status !== 'failed') ||
    typeof update.toolCallId !== 'string' || !update.toolCallId) return null;
  return NO_ROUND_QUOTA_SUMMARY.test(extractUpdateOutputText(update)) ? update.toolCallId : null;
}

export function createTestNotification(settings: NotificationSettings): NotifyPayload {
  return {
    kind: 'test',
    title: 'Test notification',
    body: 'Desktop notifications are working.',
    when: settings.when,
    sound: settings.sound,
    bypassFocusCheck: true,
  };
}

export function createNotificationTracker(initialSessions: readonly SessionMeta[] = []): NotificationTracker {
  const lastStatusBySession = new Map<string, SessionStatus>();
  const titleBySession = new Map<string, string>();
  const notifiedStages = new Set<string>();
  const notifiedQuotaCalls = new Map<string, Set<string>>();

  for (const session of initialSessions) {
    lastStatusBySession.set(session.id, session.status);
    titleBySession.set(session.id, session.title);
  }

  return {
    evaluate(event: ServerEvent, settings: NotificationSettings): NotifyPayload | null {
      if (event.type === 'session.deleted') {
        lastStatusBySession.delete(event.sessionId);
        titleBySession.delete(event.sessionId);
        notifiedQuotaCalls.delete(event.sessionId);
        return null;
      }

      if (event.type === 'session.updated') {
        const prevStatus = lastStatusBySession.get(event.session.id);
        lastStatusBySession.set(event.session.id, event.session.status);
        titleBySession.set(event.session.id, event.session.title);

        if (!settings.enabled) {
          return null;
        }

        if (prevStatus === 'running' && event.session.status === 'idle') {
          if (!settings.events.turnFinished) {
            return null;
          }
          return {
            kind: 'turnFinished',
            title: 'Turn finished',
            body: event.session.title || 'Session is ready',
            sessionId: event.session.id,
            when: settings.when,
            sound: settings.sound,
          };
        }

        if (
          (prevStatus === 'running' &&
            (event.session.status === 'error' || event.session.status === 'disconnected')) ||
          (prevStatus === 'starting' && event.session.status === 'error')
        ) {
          if (!settings.events.turnError) {
            return null;
          }
          const disconnected = event.session.status === 'disconnected';
          return {
            kind: 'turnError',
            title: disconnected ? 'Session disconnected' : 'Turn failed',
            body:
              event.session.title ||
              (disconnected ? 'Session disconnected unexpectedly' : 'Session stopped with an error'),
            sessionId: event.session.id,
            when: settings.when,
            sound: settings.sound,
          };
        }

        return null;
      }

      if (!settings.enabled) {
        return null;
      }

      if (event.type === 'permission.request') {
        if (!settings.events.permission) {
          return null;
        }
        const toolTitle =
          isRecord(event.toolCall) && typeof event.toolCall.title === 'string' && event.toolCall.title.trim()
            ? event.toolCall.title.trim()
            : 'Action requires approval';
        const sessionTitle = titleBySession.get(event.sessionId) || 'Session';
        return {
          kind: 'permission',
          title: 'Permission needed',
          body: `${sessionTitle}: ${toolTitle}`,
          sessionId: event.sessionId,
          when: settings.when,
          sound: settings.sound,
        };
      }

      if (event.type === 'stage.updated' && !event.historical) {
        const key = finalStageKey(event.stage);
        if (key === null || notifiedStages.has(key)) return null;
        const alert = stageNotification(event.stage);
        if (!alert || !settings.events[alert.kind]) return null;
        notifiedStages.add(key);
        return {
          ...alert,
          body: event.stage.title.trim() || event.stage.id,
          sessionId: event.sessionId,
          when: settings.when,
          sound: settings.sound,
        };
      }

      if (event.type === 'session.event' && settings.events.stageNeedsYou) {
        const toolCallId = noRoundQuotaToolCallId(event.event);
        if (toolCallId === null) return null;
        const notified = notifiedQuotaCalls.get(event.sessionId) ?? new Set<string>();
        if (notified.has(toolCallId)) return null;
        notified.add(toolCallId);
        notifiedQuotaCalls.set(event.sessionId, notified);
        return {
          kind: 'stageNeedsYou',
          title: ALL_PICKS_OUT_OF_QUOTA,
          body: titleBySession.get(event.sessionId) || 'Implementer stage',
          sessionId: event.sessionId,
          when: settings.when,
          sound: settings.sound,
        };
      }

      return null;
    },

    getActiveSessionCount(): number {
      let count = 0;
      for (const status of lastStatusBySession.values()) {
        if (ACTIVE_SESSION_STATUSES.has(status)) {
          count += 1;
        }
      }
      return count;
    },
  };
}
