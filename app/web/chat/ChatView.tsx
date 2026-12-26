import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import type {
  Backend,
  CoordinatorMode,
  LoggedEvent,
  Subscription,
} from '../../shared/types.js';
import { DiffView } from '../diff/DiffView.js';
import { ResizeHandle } from '../layout/ResizeHandle.js';
import { derivePanelStatus, mergeSessionStages } from '../panel/panelTree.js';
import { useCatalog } from '../state/catalog.js';
import { pendingPermissionAnswers, useAppStore, useSessionStageLinks, useSessionStageViews } from '../state/store.js';
import { extractFilesFromDrop, hasDragFiles } from './attachments.js';
import { canCompose, Composer } from './Composer.js';
import { ImageLightbox } from './ImageLightbox.js';
import { MergeBar } from './MergeBar.js';
import { Message } from './Message.js';
import { PermissionCard } from './PermissionCard.js';
import { SessionHeader } from './SessionHeader.js';
import { StageCard } from './StageCard.js';
import { SubagentCard } from './SubagentCard.js';
import { Thought } from './Thought.js';
import { ToolGroup } from './ToolGroup.js';
import { ToolRow } from './ToolRow.js';
import {
  buildTimeline,
  extractAvailableCommands,
  resolveStageId,
  supportsPromptQueueing,
  type ChatItem,
} from './timeline.js';

export interface ChatViewProps {
  sessionId: string;
  rightOpen: boolean;
  onToggleRight: () => void;
  diffStage?: { stageId: string; title: string } | null;
  onDiffStageChange?: (next: { stageId: string; title: string } | null) => void;
  scrollToApproval?: { nonce: number; requestId: string | null } | null;
  stageJump?: StageJump | null;
}

export interface StageJump {
  sessionId: string;
  stageId: string;
}

function enrichSubagentEffort(items: ChatItem[], effortById: Map<string, string>): ChatItem[] {
  if (effortById.size === 0) {
    return items;
  }
  return items.map((item) => {
    if (item.kind !== 'subagent') {
      return item;
    }
    const effort = effortById.get(item.id) ?? item.effort;
    return {
      ...item,
      effort,
      items: enrichSubagentEffort(item.items, effortById),
    };
  });
}

const EMPTY_EVENTS: LoggedEvent[] = [];
const EMPTY_SUBSCRIPTIONS: Subscription[] = [];

const DIFF_MIN_WIDTH = 280;
const CHAT_WITH_DIFF_MIN_WIDTH = 220;
const DEFAULT_BODY_WIDTH = 900;

const NOTICE_STYLE: Record<'info' | 'warn' | 'error', string> = {
  info: 'border-line bg-panel text-muted',
  warn: 'border-warn/45 bg-warn/10 text-warn',
  error: 'border-err/45 bg-err/10 text-err',
};

export function ChatView({
  sessionId,
  rightOpen,
  onToggleRight,
  diffStage: controlledDiffStage,
  onDiffStageChange,
  scrollToApproval,
  stageJump,
}: ChatViewProps) {
  const session = useAppStore((state) => state.sessions[sessionId]);
  const events = useAppStore((state) => state.eventsBySession[sessionId] ?? EMPTY_EVENTS);
  const historyStatus = useAppStore((state) => state.historyStatus[sessionId]);
  const loadSessionEvents = useAppStore((state) => state.loadSessionEvents);
  const activity = useAppStore((state) => state.activityBySession[sessionId]);
  const stagesById = useSessionStageViews(sessionId);
  const stageIdByToolCall = useSessionStageLinks(sessionId);
  const stages = useMemo(
    () => mergeSessionStages(activity, stagesById, Object.keys(stagesById)),
    [activity, stagesById],
  );
  const worktreeResult = useAppStore((state) => state.worktreeResultBySession[sessionId]);
  const subscriptions = useAppStore((state) => state.settings?.subscriptions ?? EMPTY_SUBSCRIPTIONS);
  const sessionError = useAppStore((state) => state.errorByView[sessionId]);
  const clearViewError = useAppStore((state) => state.clearViewError);
  const sendCommand = useAppStore((state) => state.sendCommand);
  const addDraftFiles = useAppStore((state) => state.addDraftFiles);
  const requests = useAppStore((state) => state.requests);
  const answeringPermissions = useMemo(() => pendingPermissionAnswers(requests, sessionId), [requests, sessionId]);
  const catalog = useCatalog();
  const modes = session && catalog?.coordinators[session.team.coordinator.backend]?.modes;

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const stickToBottomRef = useRef(true);
  const lastApprovalJumpRef = useRef<typeof scrollToApproval>(null);
  const lastStageJumpRef = useRef<{ request: StageJump; target: HTMLElement } | null>(null);
  const jumpScrollTopRef = useRef<number | null>(null);
  const [bodyWidth, setBodyWidth] = useState(0);
  const [diffWidth, setDiffWidth] = useState<number | null>(null);
  const [localDiffStage, setLocalDiffStage] = useState<{ stageId: string; title: string } | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [previewImage, setPreviewImage] = useState<{ src: string; name: string } | null>(null);
  const diffStage = controlledDiffStage !== undefined ? controlledDiffStage : localDiffStage;
  const setDiffStage = onDiffStageChange ?? setLocalDiffStage;

  useEffect(() => {
    const el = bodyRef.current;
    if (!el) {
      return;
    }
    const updateWidth = (): void => {
      setBodyWidth(Math.round(el.getBoundingClientRect().width));
    };
    updateWidth();
    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(() => {
      updateWidth();
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, []);

  const measuredBodyWidth = bodyWidth > 0 ? bodyWidth : DEFAULT_BODY_WIDTH;
  const diffMax = Math.max(200, measuredBodyWidth - CHAT_WITH_DIFF_MIN_WIDTH);
  const diffMin = Math.min(DIFF_MIN_WIDTH, diffMax);
  const diffDefault = Math.min(diffMax, Math.max(diffMin, Math.round(measuredBodyWidth * 0.5)));
  const effectiveDiffWidth = Math.min(diffMax, Math.max(diffMin, diffWidth ?? diffDefault));

  const subagentEffortById = useMemo(() => {
    const map = new Map<string, string>();
    for (const run of activity?.subagents ?? []) {
      if (run.effort) {
        map.set(run.id, run.effort);
      }
    }
    return map;
  }, [activity?.subagents]);

  const items = useMemo(
    () => enrichSubagentEffort(buildTimeline(events, modes), subagentEffortById),
    [events, modes, subagentEffortById],
  );
  const jumpStageId = stageJump?.sessionId === sessionId ? stageJump.stageId : null;
  const hasStageCard = jumpStageId !== null && items.some((item) =>
    item.kind === 'stage' && resolveStageId(item.stageId, stageIdByToolCall[item.toolCallId]) === jumpStageId,
  );
  const recordStageId = jumpStageId !== null && !hasStageCard &&
    (stagesById[jumpStageId] || activity?.stages.some(({ id }) => id === jumpStageId))
    ? jumpStageId : null;
  const commands = useMemo(() => extractAvailableCommands(events), [events]);
  const promptQueueing = useMemo(() => supportsPromptQueueing(events), [events]);

  const coordinatorBackend: Backend = session?.team.coordinator.backend ?? 'claude';
  const status = session?.status ?? 'idle';
  const summaryDotClass = useMemo(
    () =>
      derivePanelStatus({
        session,
        events,
        items,
        activity,
        stagesById,
        stageIdByToolCall,
        worktreeResult,
      }).dotClass,
    [session, events, items, activity, stagesById, stageIdByToolCall, worktreeResult],
  );

  useEffect(() => {
    stickToBottomRef.current = true;
    jumpScrollTopRef.current = null;
    setDiffStage(null);
    setPreviewImage(null);
  }, [sessionId, setDiffStage]);

  useLayoutEffect(() => {
    const root = scrollRef.current;
    if (!root || !stageJump || stageJump.sessionId !== sessionId) return;
    const previous = lastStageJumpRef.current;
    // Late history can replace the focused record card with its transcript card.
    if (previous?.request === stageJump && (
      previous.target.isConnected || jumpScrollTopRef.current === null ||
      root.ownerDocument.activeElement !== root.ownerDocument.body
    )) return;
    const target = Array.from(root.querySelectorAll<HTMLElement>('[data-stage-id]'))
      .reverse().find((card) => card.dataset.stageId === stageJump.stageId);
    if (!target) return;
    lastStageJumpRef.current = { request: stageJump, target };
    stickToBottomRef.current = false;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'start' });
    jumpScrollTopRef.current = root.scrollTop;
  }, [items, recordStageId, sessionId, stageIdByToolCall, stageJump]);

  useEffect(() => {
    const root = scrollRef.current;
    if (!root || !scrollToApproval || lastApprovalJumpRef.current === scrollToApproval) return;
    const target = Array.from(root.querySelectorAll<HTMLElement>('[data-permission-request-id]:not([data-permission-request-id=""])[data-state="pending"]'))
      .reverse()
      .find((card) => scrollToApproval.requestId === null || card.dataset.permissionRequestId === scrollToApproval.requestId);
    if (!target) return;

    lastApprovalJumpRef.current = scrollToApproval;
    stickToBottomRef.current = false;
    const action = target.querySelector<HTMLElement>('button[data-permission-option="allow_once"]:enabled') ??
      target.querySelector<HTMLElement>('button[data-permission-option="allow_always"]:enabled') ??
      target.querySelector<HTMLElement>('button[data-permission-option]:enabled');
    (action ?? target).focus({ preventScroll: true });
    target.scrollIntoView({ block: 'center' });
    jumpScrollTopRef.current = root.scrollTop;
  }, [items, scrollToApproval]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickToBottomRef.current) {
      return;
    }
    el.scrollTop = el.scrollHeight;
  }, [items.length, events.length, sessionId]);

  const handleScroll = (): void => {
    const el = scrollRef.current;
    if (!el) {
      return;
    }
    // The jump's own scroll event must not turn automatic bottom scrolling back on.
    if (jumpScrollTopRef.current === el.scrollTop) return;
    jumpScrollTopRef.current = null;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
  };

  const handleChatDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (!hasDragFiles(event.dataTransfer)) {
      return;
    }
    event.preventDefault();
    setDragOver(true);
  };

  const handleChatDragLeave = (event: DragEvent<HTMLDivElement>): void => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) {
      return;
    }
    setDragOver(false);
  };

  const handleChatDrop = (event: DragEvent<HTMLDivElement>): void => {
    setDragOver(false);
    const files = extractFilesFromDrop(event.dataTransfer);
    if (files.length === 0) {
      return;
    }
    event.preventDefault();
    if (canCompose(status, promptQueueing)) {
      void addDraftFiles(sessionId, files);
    }
  };

  const handleCancel = useCallback((): void => {
    sendCommand({ type: 'session.cancel', sessionId }, sessionId);
  }, [sendCommand, sessionId]);

  const handleReconnect = useCallback((): void => {
    clearViewError(sessionId);
    sendCommand({ type: 'session.open', sessionId }, sessionId);
  }, [clearViewError, sendCommand, sessionId]);

  const handleModeChange = useCallback(
    (mode: CoordinatorMode): void => {
      clearViewError(sessionId);
      sendCommand({ type: 'session.setMode', sessionId, mode }, sessionId);
    },
    [clearViewError, sendCommand, sessionId],
  );

  const handlePermissionAnswer = useCallback(
    (permissionId: string, optionId: string | null, alwaysAllow: boolean): void => {
      clearViewError(sessionId);
      sendCommand({
        type: 'permission.answer',
        sessionId,
        permissionId,
        optionId,
        alwaysAllow,
      }, sessionId);
    },
    [clearViewError, sendCommand, sessionId],
  );

  const isSessionInactive = status === 'idle' || status === 'disconnected' || status === 'error';

  const renderItem = (item: ChatItem, index: number) => {
    switch (item.kind) {
      case 'user':
        return (
          <Message
            key={`user-${index}`}
            role="user"
            text={item.text}
            sessionId={sessionId}
            attachments={item.attachments}
            onPreviewImage={setPreviewImage}
          />
        );
      case 'assistant':
        return (
          <Message
            key={`assistant-${index}`}
            role="assistant"
            text={item.text}
            backend={coordinatorBackend}
            sessionId={sessionId}
          />
        );
      case 'thought':
        return <Thought key={`thought-${index}`} text={item.text} />;
      case 'tool':
        return <ToolRow key={item.call.id} call={item.call} />;
      case 'toolGroup':
        return <ToolGroup key={`group-${index}`} calls={item.calls} label={item.label} />;
      case 'subagent':
        return <SubagentCard key={item.id} item={item} sessionId={sessionId} />;
      case 'stage':
        return (
          <StageCard
            key={item.toolCallId}
            sessionId={sessionId}
            stageId={item.stageId}
            toolCallId={item.toolCallId}
            callMeta={item.callMeta}
            onViewDiff={(stageId, title) => setDiffStage({ stageId, title })}
          />
        );
      case 'permission':
        if (historyStatus && item.state === 'pending') return null;
        return (
          <PermissionCard
            key={item.requestId ? `perm-${item.requestId}` : `perm-unknown-${index}`}
            item={item}
            agent={coordinatorBackend}
            expired={isSessionInactive}
            answering={answeringPermissions.has(item.requestId)}
            onAnswer={handlePermissionAnswer}
          />
        );
      case 'stopped':
        return (
          <div key={`stopped-${index}`} className="flex items-center gap-2 text-[12px] text-muted">
            <span className="h-px flex-1 bg-line" aria-hidden="true" />
            <span>Stopped by you</span>
            <span className="h-px flex-1 bg-line" aria-hidden="true" />
          </div>
        );
      case 'notice':
        return (
          <div
            key={`notice-${index}`}
            className={`rounded-[10px] border px-3 py-2 text-[12.5px] whitespace-pre-wrap break-words ${NOTICE_STYLE[item.tone]}`}
          >
            {item.text}
          </div>
        );
    }
  };

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-win">
      {canCompose(status, promptQueueing) && (
        <button
          type="button"
          onClick={() => composerInputRef.current?.focus()}
          className="sr-only rounded-[8px] border border-line2 bg-panel px-3 py-1 text-text focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-40"
        >
          Skip to composer
        </button>
      )}
      <SessionHeader
        session={session}
        status={status}
        subscriptions={subscriptions}
        rightOpen={rightOpen}
        summaryDotClass={summaryDotClass}
        onModeChange={handleModeChange}
        onReconnect={handleReconnect}
        onToggleRight={onToggleRight}
      />

      {session?.checkout.kind === 'worktree' && (
        <MergeBar
          key={sessionId}
          sessionId={sessionId}
          checkout={session.checkout}
          status={status}
          events={events}
          stages={stages}
        />
      )}

      <div ref={bodyRef} className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <div
          onDragOver={handleChatDragOver}
          onDragLeave={handleChatDragLeave}
          onDrop={handleChatDrop}
          className="relative flex min-h-0 min-w-0 flex-1 flex-col"
        >
          {dragOver && (
            <div
              data-testid="chat-drop-overlay"
              className="pointer-events-none absolute inset-3 z-30 flex items-center justify-center rounded-[16px] border-2 border-dashed border-accent bg-panel/80 text-[14px] font-medium text-accent"
            >
              Drop files or images to attach
            </div>
          )}
          <div ref={scrollRef} onScroll={handleScroll} className="min-h-0 flex-1 overflow-y-auto py-5">
            <div className="mx-auto flex w-full max-w-[700px] flex-col gap-3.5 px-[22px]">
              {historyStatus && (
                <div role="status" className="py-2 text-center text-[13px] text-muted">
                  {historyStatus === 'loading' ? 'Syncing conversation…' : (
                    <>
                      Could not load the full conversation.{' '}
                      <button type="button" className="text-accent underline" onClick={() => void loadSessionEvents(sessionId)}>
                        Retry
                      </button>
                    </>
                  )}
                </div>
              )}
              {!historyStatus && items.length === 0 && !recordStageId ? (
                <p className="py-8 text-center text-[13px] text-muted">
                  {status === 'starting' ? 'Starting coordinator...' : 'No messages yet.'}
                </p>
              ) : (
                items.map((item, index) => renderItem(item, index))
              )}
              {recordStageId && (
                <StageCard
                  key={recordStageId}
                  sessionId={sessionId}
                  stageId={recordStageId}
                  onViewDiff={(stageId, title) => setDiffStage({ stageId, title })}
                />
              )}
            </div>
          </div>

          {sessionError && (
            <div className="mx-auto mb-2 flex w-[calc(100%-44px)] max-w-[700px] items-center justify-between gap-2 rounded-[10px] border border-err/45 bg-err/10 px-3 py-2 text-[12.5px] text-err">
              <span className="min-w-0 truncate">{sessionError}</span>
              <button type="button" onClick={() => clearViewError(sessionId)} className="shrink-0 text-[11.5px] underline">
                Dismiss
              </button>
            </div>
          )}

          <Composer
            key={sessionId}
            sessionId={sessionId}
            status={status}
            commands={commands}
            promptQueueing={promptQueueing}
            onCancel={handleCancel}
            inputRef={composerInputRef}
          />
        </div>

        {diffStage && (
          <div
            data-testid="diff-panel"
            className="relative flex min-h-0 min-w-0 shrink-0"
            style={{ width: effectiveDiffWidth }}
          >
            <ResizeHandle
              side="right"
              width={effectiveDiffWidth}
              min={diffMin}
              max={diffMax}
              defaultWidth={diffDefault}
              label="Resize diff panel"
              testId="resize-diff"
              onResize={setDiffWidth}
              onCommit={setDiffWidth}
            />
            <DiffView
              stageId={diffStage.stageId}
              title={diffStage.title}
              onClose={() => setDiffStage(null)}
            />
          </div>
        )}
      </div>

      {previewImage && <ImageLightbox image={previewImage} onClose={() => setPreviewImage(null)} />}
    </div>
  );
}
