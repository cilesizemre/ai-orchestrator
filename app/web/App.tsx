import { useCallback, useEffect, useState } from 'react';
import { PANEL_LIMITS } from '../shared/layout.js';
import type { MenuCommand } from '../shared/menuCommands.js';
import type { Team } from '../shared/types.js';
import { ChatView, type StageJump } from './chat/ChatView.js';
import { menuCommandFromKey } from './layout/keyboardShortcuts.js';
import { ResizablePanel } from './layout/ResizablePanel.js';
import { usePanelWidths } from './layout/usePanelWidths.js';
import { NewSession } from './newSession/NewSession.js';
import { SessionPanel } from './panel/SessionPanel.js';
import { SettingsView } from './settings/SettingsView.js';
import { settingsHash, settingsTabFromHash, stagesRepoFromHash } from './settings/settingsNavigation.js';
import { AppBanners } from './layout/AppBanners.js';
import { groupSessionsByRepo, openIdleSession, Sidebar } from './sidebar/Sidebar.js';
import { useAppStore } from './state/store.js';
import { wsClient } from './state/wsClient.js';

// Match #/session/<id> hash routes.
const SESSION_HASH_RE = /^#\/session\/([^/?#]+)$/;

function parseSessionIdFromHash(hash: string): string | null {
  const match = SESSION_HASH_RE.exec(hash);
  if (!match?.[1]) {
    return null;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export function App() {
  const activeSessionId = useAppStore((state) => state.activeSessionId);
  const settings = useAppStore((state) => state.settings);
  const setConnection = useAppStore((state) => state.setConnection);
  const setActiveSession = useAppStore((state) => state.setActiveSession);
  const handleServerEvent = useAppStore((state) => state.handleServerEvent);
  const loadSessions = useAppStore((state) => state.loadSessions);
  const loadSessionEvents = useAppStore((state) => state.loadSessionEvents);
  const loadSessionActivity = useAppStore((state) => state.loadSessionActivity);
  const loadSettings = useAppStore((state) => state.loadSettings);
  const loadQuota = useAppStore((state) => state.loadQuota);
  const loadUpdateStatus = useAppStore((state) => state.loadUpdateStatus);

  const [rightOpen, setRightOpen] = useState(true);
  const [newSessionTeam, setNewSessionTeam] = useState<Team | null>(null);
  const [settingsRoute, setSettingsRoute] = useState(() => window.location.hash);
  const settingsTab = settingsTabFromHash(settingsRoute);
  const settingsOpen = settingsTab !== null;
  const [diffStage, setDiffStage] = useState<{ stageId: string; title: string } | null>(null);
  const [scrollToApproval, setScrollToApproval] = useState<{ nonce: number; requestId: string | null } | null>(null);
  const [stageJump, setStageJump] = useState<StageJump | null>(null);
  const { fit, leftMax, rightMax, resize, commit } = usePanelWidths(rightOpen);

  useEffect(() => {
    const theme = settings?.theme ?? 'dark';
    document.documentElement.dataset.theme = theme;
  }, [settings?.theme]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.has('token')) {
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.hash}`);
    }

    const syncFromHash = (): void => {
      const hash = window.location.hash;
      const tab = settingsTabFromHash(hash);
      setSettingsRoute(hash);
      setStageJump(null);
      if (tab !== null) {
        return;
      }
      const id = parseSessionIdFromHash(hash);
      setActiveSession(id);
      setDiffStage(null);
      setScrollToApproval(null);
      if (id) {
        void loadSessionEvents(id);
        void loadSessionActivity(id);
      }
    };

    syncFromHash();
    window.addEventListener('hashchange', syncFromHash);

    const unsubState = wsClient.onState((state) => {
      setConnection(state);
      if (state === 'connected') {
        void loadSessions();
        void loadSettings();
        void loadQuota();
        void loadUpdateStatus();
      }
    });
    const unsubEvent = wsClient.onEvent((event) => {
      const prevActive = useAppStore.getState().activeSessionId;
      handleServerEvent(event);
      if (event.type === 'session.deleted' && prevActive === event.sessionId) {
        if (parseSessionIdFromHash(window.location.hash) === event.sessionId) {
          window.location.hash = '';
        }
      }
    });

    wsClient.connect();

    return () => {
      window.removeEventListener('hashchange', syncFromHash);
      unsubState();
      unsubEvent();
      wsClient.disconnect();
    };
  }, [
    handleServerEvent,
    loadSessionActivity,
    loadQuota,
    loadUpdateStatus,
    loadSessionEvents,
    loadSessions,
    loadSettings,
    setActiveSession,
    setConnection,
  ]);

  const selectSession = useCallback((id: string | null): void => {
    setSettingsRoute('');
    window.location.hash = id ? `#/session/${encodeURIComponent(id)}` : '';
  }, []);

  const toggleSettings = (): void => {
    if (settingsOpen) {
      if (activeSessionId) {
        window.location.hash = `#/session/${encodeURIComponent(activeSessionId)}`;
      } else {
        window.location.hash = '';
      }
    } else {
      window.location.hash = settingsHash('general');
    }
  };

  const toggleRight = useCallback((): void => {
    setRightOpen((open) => !open);
  }, []);

  const handleMenuCommand = useCallback((command: MenuCommand): void => {
    const hash = window.location.hash;
    switch (command) {
      case 'open-settings':
        if (settingsTabFromHash(hash) === null) window.location.hash = settingsHash('general');
        return;
      case 'new-session':
        selectSession(null);
        return;
      case 'toggle-summary':
        toggleRight();
        return;
      case 'stop-session': {
        const id = parseSessionIdFromHash(hash);
        const session = id ? useAppStore.getState().sessions[id] : undefined;
        if (session?.acpSessionId && (session.status === 'running' || session.status === 'waiting')) {
          wsClient.send({ type: 'session.cancel', sessionId: session.id });
        }
        return;
      }
      case 'next-session':
      case 'previous-session': {
        const { activeSessionId, sessions, sessionOrder, settings } = useAppStore.getState();
        const visible = groupSessionsByRepo(sessionOrder, sessions).flatMap(({ repo, activeSessions, doneSessions }) =>
          (settings?.doneGroupFolded?.[repo] ?? true) ? activeSessions : [...activeSessions, ...doneSessions],
        );
        if (visible.length === 0) return;
        const sessionId = parseSessionIdFromHash(hash);
        const current = sessionId ?? activeSessionId;
        const index = visible.findIndex((session) => session.id === current);
        const direction = command === 'next-session' ? 1 : -1;
        const nextIndex = index === -1
          ? (direction === 1 ? 0 : visible.length - 1)
          : (index + direction + visible.length) % visible.length;
        const next = visible[nextIndex];
        if (next && next.id !== sessionId) {
          selectSession(next.id);
          openIdleSession(next);
        }
      }
    }
  }, [selectSession, toggleRight]);

  useEffect(() => {
    const dispatch = (command: MenuCommand): boolean => {
      const modal = document.querySelector('dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]');
      if (modal) return false;
      handleMenuCommand(command);
      return true;
    };
    if (window.aiOrchestrator?.onMenuCommand) {
      return window.aiOrchestrator.onMenuCommand(dispatch);
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      const command = menuCommandFromKey(event);
      if (command && dispatch(command)) event.preventDefault();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleMenuCommand]);

  return (
    <div
      className="flex h-full w-full overflow-hidden bg-win text-text"
      onKeyDownCapture={(event) => {
        // Let the browser dismiss the popover before window shortcuts handle Escape.
        if (event.key === 'Escape' && event.currentTarget.querySelector('[popover]:popover-open')) {
          event.stopPropagation();
        }
      }}
    >
      <ResizablePanel
        side="left"
        width={fit.left}
        min={PANEL_LIMITS.left.min}
        max={leftMax}
        defaultWidth={PANEL_LIMITS.left.defaultWidth}
        onResize={(width) => resize('left', width)}
        onCommit={(width) => commit('left', width)}
      >
        <Sidebar
          activeSessionId={activeSessionId}
          settingsOpen={settingsOpen}
          onNewSession={() => selectSession(null)}
          onSelectSession={selectSession}
          onToggleSettings={toggleSettings}
        />
      </ResizablePanel>

      <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-win">
        <AppBanners />
        {settingsOpen ? (
          <SettingsView
            initialTab={settingsTab ?? 'general'}
            onTabChange={(tab) => { window.location.hash = settingsHash(tab); }}
            stagesRepo={stagesRepoFromHash(settingsRoute)}
            onStagesRepoChange={(repo) => { window.location.hash = settingsHash('stages', repo); }}
            onClose={toggleSettings}
            rightOpen={fit.rightVisible}
            onToggleRight={toggleRight}
          />
        ) : activeSessionId ? (
          <ChatView
            sessionId={activeSessionId}
            rightOpen={fit.rightVisible}
            onToggleRight={toggleRight}
            diffStage={diffStage}
            onDiffStageChange={setDiffStage}
            scrollToApproval={scrollToApproval}
            stageJump={stageJump}
          />
        ) : (
          <NewSession
            rightOpen={fit.rightVisible}
            onToggleRight={toggleRight}
            onSessionCreated={(id) => selectSession(id)}
            onTeamPreviewChange={setNewSessionTeam}
          />
        )}
      </main>

      {rightOpen && fit.rightVisible && (
        <ResizablePanel
          side="right"
          width={fit.right}
          min={PANEL_LIMITS.right.min}
          max={rightMax}
          defaultWidth={PANEL_LIMITS.right.defaultWidth}
          onResize={(width) => resize('right', width)}
          onCommit={(width) => commit('right', width)}
        >
          <SessionPanel
            sessionId={activeSessionId}
            newSessionTeam={settingsOpen ? undefined : newSessionTeam}
            onClose={() => setRightOpen(false)}
            onViewDiff={
              activeSessionId && !settingsOpen
                ? (stageId, title) => setDiffStage({ stageId, title })
                : undefined
            }
            onJumpToApproval={
              activeSessionId && !settingsOpen
                ? (requestId) =>
                    setScrollToApproval((prev) => ({
                      nonce: (prev?.nonce ?? 0) + 1,
                      requestId,
                    }))
                : undefined
            }
            onJumpToStage={
              activeSessionId && !settingsOpen
                ? (stageId) => {
                    setDiffStage((current) => current?.stageId === stageId ? current : null);
                    setStageJump({ sessionId: activeSessionId, stageId });
                  }
                : undefined
            }
            onReconnect={
              activeSessionId
                ? () => {
                    useAppStore.getState().clearError();
                    wsClient.send({ type: 'session.open', sessionId: activeSessionId });
                  }
                : undefined
            }
          />
        </ResizablePanel>
      )}
    </div>
  );
}
