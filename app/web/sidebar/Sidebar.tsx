import { useCallback, useEffect, useRef, useState } from 'react';
import type { SessionMeta, SessionStatus } from '../../shared/types.js';
import { settingsHash } from '../settings/settingsNavigation.js';
import { useAppStore } from '../state/store.js';
import { wsClient, type ConnectionState } from '../state/wsClient.js';
import { QuotaBlock } from './QuotaBlock.js';
import { RenameSessionDialog } from './RenameSessionDialog.js';
import {
  SessionActionDialog,
  type SessionActionDialogResult,
} from './SessionActionDialog.js';
import {
  fetchWorktreeStatus,
  resolveSessionActionDialog,
  type SessionActionKind,
  type SessionActionPlan,
} from './sessionActions.js';

export interface RepoGroup {
  repo: string;
  name: string;
  activeSessions: SessionMeta[];
  doneSessions: SessionMeta[];
  sessions: SessionMeta[];
}

const CONNECTION_DOT_CLASS: Record<ConnectionState, string> = {
  connected: 'bg-ok',
  connecting: 'bg-warn',
  disconnected: 'bg-err',
  expired: 'bg-err',
};

const CONNECTION_LABEL: Record<ConnectionState, string> = {
  connected: 'Connected',
  connecting: 'Connecting',
  disconnected: 'Disconnected',
  expired: 'Session expired',
};

const SESSION_DOT_CLASS: Record<SessionStatus, string> = {
  starting: 'bg-accent',
  running: 'bg-accent ring-[3px] ring-accent/20',
  waiting: 'bg-warn ring-[3px] ring-warn/20',
  idle: 'bg-dim',
  disconnected: 'bg-err',
  error: 'bg-err',
};

const SESSION_STATE_TEXT: Record<SessionStatus, string> = {
  starting: 'starting',
  running: 'running',
  waiting: 'waiting for you',
  idle: 'idle',
  disconnected: 'disconnected',
  error: 'error',
};

const SESSION_FILTER_THRESHOLD = 8;

function sessionTime(value: string, now: number): { short: string; full: string } | null {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const minutes = Math.floor(Math.max(0, now - date.getTime()) / 60_000);
  const hours = Math.floor(minutes / 60);
  const full = date.toLocaleString();
  if (minutes < 1) return { short: 'Now', full };
  if (minutes < 60) return { short: `${minutes}m`, full };
  if (hours < 24) return { short: `${hours}h`, full };
  if (hours < 7 * 24) return { short: date.toLocaleDateString(undefined, { weekday: 'short' }), full };
  const year = date.getFullYear() !== new Date(now).getFullYear() ? '2-digit' : undefined;
  return { short: date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year }), full };
}

function matchesSession(session: SessionMeta | undefined, query: string): boolean {
  return !!session && [session.title, session.promptPreview, session.repo, session.checkout.branch]
    .some((value) => value?.toLocaleLowerCase().includes(query));
}

function repoName(repo: string): string {
  return repo.split('/').filter(Boolean).pop() ?? repo;
}

export function groupSessionsByRepo(order: string[], sessions: Record<string, SessionMeta>): RepoGroup[] {
  const groups = new Map<string, RepoGroup>();
  for (const id of order) {
    const session = sessions[id];
    if (!session) {
      continue;
    }
    let group = groups.get(session.repo);
    if (!group) {
      group = {
        repo: session.repo,
        name: repoName(session.repo),
        activeSessions: [],
        doneSessions: [],
        sessions: [],
      };
      groups.set(session.repo, group);
    }
    if (session.doneAt === null) {
      group.activeSessions.push(session);
    } else {
      group.doneSessions.push(session);
    }
  }
  for (const group of groups.values()) {
    group.sessions = [...group.activeSessions, ...group.doneSessions];
  }
  return [...groups.values()];
}

export function openIdleSession(session: SessionMeta): void {
  if (session.status === 'idle' && session.doneAt === null) {
    wsClient.send({ type: 'session.open', sessionId: session.id });
  }
}

export interface SidebarProps {
  activeSessionId: string | null;
  settingsOpen: boolean;
  onNewSession: () => void;
  onSelectSession: (id: string) => void;
  onToggleSettings: () => void;
}

interface RowMenuState {
  sessionId: string;
  x: number;
  y: number;
}

interface DialogState {
  session: SessionMeta;
  plan: Extract<SessionActionPlan, { mode: 'dialog' }>;
}

function SessionItem({
  session,
  now,
  selected,
  menuOpen,
  onSelect,
  onOpenMenu,
  onToggleMenu,
}: {
  session: SessionMeta;
  now: number;
  selected: boolean;
  menuOpen: boolean;
  onSelect: (session: SessionMeta) => void;
  onOpenMenu: (session: SessionMeta, pos: { x: number; y: number }) => void;
  onToggleMenu: (session: SessionMeta, pos: { x: number; y: number }) => void;
}) {
  const label = session.title || 'Untitled session';
  const prompt = session.promptPreview === label ? undefined : session.promptPreview;
  const tooltip = prompt ? `${label}\n${prompt}` : label;
  const started = sessionTime(session.createdAt, now);
  return (
    <div
      className="group relative flex items-center rounded-[8px]"
      onContextMenu={(event) => {
        event.preventDefault();
        onOpenMenu(session, { x: event.clientX, y: event.clientY });
      }}
    >
      <button
        type="button"
        data-testid="session-item"
        data-session-id={session.id}
        title={tooltip}
        aria-current={selected ? 'page' : undefined}
        onClick={() => onSelect(session)}
        className={`flex w-full items-start gap-2 rounded-[8px] py-2 pr-8 pl-2.5 text-left text-[13px] ${
          selected ? 'bg-panel2 text-text' : 'text-muted hover:bg-panel2/60 hover:text-text'
        }`}
      >
        <span
          data-testid="session-dot"
          data-status={session.status}
          className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${SESSION_DOT_CLASS[session.status]}`}
        />
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-1.5">
            <span className="min-w-0 flex-1 truncate font-medium text-text">{label}</span>
            {started && (
              <time dateTime={session.createdAt} title={started.full} className="shrink-0 text-[10.5px] tabular-nums text-dim">
                {started.short}
              </time>
            )}
          </span>
          {prompt && <span className="block truncate text-[11.5px] text-muted">{prompt}</span>}
          <span className="block truncate text-[11.5px] text-muted">
            ⎇ {session.checkout.branch || 'HEAD'} · {SESSION_STATE_TEXT[session.status]}
          </span>
        </span>
      </button>
      <button
        type="button"
        data-testid="session-menu-button"
        aria-label={`Actions for ${label}`}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={(event) => {
          event.stopPropagation();
          const rect = event.currentTarget.getBoundingClientRect();
          onToggleMenu(session, { x: rect.right, y: rect.bottom + 4 });
        }}
        className={`absolute right-1.5 inline-flex h-6 w-6 items-center justify-center rounded-[6px] text-[14px] text-muted hover:bg-panel2 hover:text-text focus:opacity-100 ${
          menuOpen
            ? 'bg-panel2 text-text opacity-100'
            : 'opacity-0 group-focus-within:opacity-100 group-hover:opacity-100'
        }`}
      >
        ⋯
      </button>
    </div>
  );
}

export function Sidebar({ activeSessionId, settingsOpen, onNewSession, onSelectSession, onToggleSettings }: SidebarProps) {
  const connectionState = useAppStore((state) => state.connection);
  const updating = useAppStore((state) => state.updating);
  const sessions = useAppStore((state) => state.sessions);
  const sessionOrder = useAppStore((state) => state.sessionOrder);
  const settings = useAppStore((state) => state.settings);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const showFilter = sessionOrder.length > SESSION_FILTER_THRESHOLD;
  const [filter, setFilter] = useState('');
  const query = showFilter ? filter.trim().toLocaleLowerCase() : '';
  const groups = groupSessionsByRepo(query ? sessionOrder.filter((id) => matchesSession(sessions[id], query)) : sessionOrder, sessions);
  const [now, setNow] = useState(Date.now);

  const [rowMenu, setRowMenu] = useState<RowMenuState | null>(null);
  const [dialogState, setDialogState] = useState<DialogState | null>(null);
  const [renameSession, setRenameSession] = useState<SessionMeta | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const closeRename = useCallback(() => setRenameSession(null), []);

  const menuSession = rowMenu ? sessions[rowMenu.sessionId] : undefined;

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!rowMenu) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setRowMenu(null);
      }
    };
    const onOutsidePointer = (event: Event): void => {
      const target = event.target as HTMLElement | null;
      if (!target) {
        return;
      }
      if (menuRef.current?.contains(target)) {
        return;
      }
      if (target.closest('[data-testid="session-menu-button"]')) {
        return;
      }
      setRowMenu(null);
    };
    const onScroll = (): void => {
      setRowMenu(null);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('pointerdown', onOutsidePointer);
    window.addEventListener('mousedown', onOutsidePointer);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pointerdown', onOutsidePointer);
      window.removeEventListener('mousedown', onOutsidePointer);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [rowMenu]);

  const selectSession = (session: SessionMeta): void => {
    onSelectSession(session.id);
    openIdleSession(session);
  };

  const toggleDoneGroup = (repo: string, folded: boolean): void => {
    void updateSettings({
      doneGroupFolded: {
        ...(settings?.doneGroupFolded ?? {}),
        [repo]: !folded,
      },
    });
  };

  const openMenu = (session: SessionMeta, pos: { x: number; y: number }): void => {
    setRowMenu({ sessionId: session.id, x: pos.x, y: pos.y });
  };

  const toggleMenu = (session: SessionMeta, pos: { x: number; y: number }): void => {
    setRowMenu((prev) =>
      prev && prev.sessionId === session.id ? null : { sessionId: session.id, x: pos.x, y: pos.y },
    );
  };

  const handleReopen = (session: SessionMeta): void => {
    setRowMenu(null);
    wsClient.send({ type: 'session.reopen', sessionId: session.id });
  };

  const handleSessionAction = async (
    action: SessionActionKind,
    session: SessionMeta,
  ): Promise<void> => {
    setRowMenu(null);
    const status = await fetchWorktreeStatus(session);
    const plan = resolveSessionActionDialog(
      action,
      session,
      status,
      useAppStore.getState().settings?.sessionActionPrefs,
    );
    if (plan.mode === 'execute') {
      wsClient.send({
        type: 'session.markDone',
        sessionId: session.id,
        removeWorktree: plan.removeWorktree,
      });
      return;
    }
    setDialogState({ session, plan });
  };

  const handleDialogConfirm = (result: SessionActionDialogResult): void => {
    const current = dialogState;
    setDialogState(null);
    if (!current) {
      return;
    }
    if (result.remember) {
      const currentPrefs = useAppStore.getState().settings?.sessionActionPrefs ?? {};
      void updateSettings({
        sessionActionPrefs: {
          ...currentPrefs,
          [current.plan.action]: { removeWorktree: result.removeWorktree },
        },
      });
    }
    if (current.plan.action === 'markDone') {
      wsClient.send({
        type: 'session.markDone',
        sessionId: current.session.id,
        removeWorktree: result.removeWorktree,
        ...(result.force ? { force: true } : {}),
      });
    } else {
      wsClient.send({
        type: 'session.delete',
        sessionId: current.session.id,
        removeWorktree: result.removeWorktree,
        ...(result.force ? { force: true } : {}),
      });
    }
  };

  const menuWidth = 160;
  const menuHeight = 100;
  const clampedMenuX = rowMenu
    ? Math.max(8, Math.min(rowMenu.x, window.innerWidth - menuWidth - 8))
    : 0;
  const clampedMenuY = rowMenu
    ? Math.max(8, Math.min(rowMenu.y, window.innerHeight - menuHeight - 8))
    : 0;

  return (
    <aside data-testid="sidebar" className="flex w-full min-w-0 flex-col border-r border-line bg-panel">
      <div className="p-3">
        <button
          type="button"
          onClick={onNewSession}
          className="flex w-full items-center justify-between rounded-[9px] border border-line2 bg-panel2 px-3 py-2 text-[13px] font-medium text-text hover:border-accent"
        >
          <span>+ New session</span>
          <kbd className="font-mono text-[11px] text-dim">⌘N</kbd>
        </button>
        {showFilter && (
          <input
            type="search"
            aria-label="Filter sessions"
            placeholder="Filter sessions"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            className="mt-2 w-full rounded-[8px] border border-line2 bg-win px-2.5 py-1.5 text-[12px] text-text"
          />
        )}
      </div>

      <nav aria-label="Sessions" className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {groups.length === 0 ? (
          <p className="mt-2 px-2 text-[12.5px] text-muted">{query ? 'No matching sessions.' : 'No sessions yet.'}</p>
        ) : (
          groups.map((group) => {
            const folded = !query && (settings?.doneGroupFolded?.[group.repo] ?? true);
            return (
              <div key={group.repo} role="group" aria-label={group.name} data-repo={group.repo} className="mb-1">
                <div className="flex items-baseline justify-between gap-2 px-2 pt-2.5 pb-1 text-[11px] text-dim">
                  <span title={group.repo} className="truncate uppercase tracking-[0.06em]">{group.name}</span>
                  <a href={settingsHash('stages', group.repo)} aria-label={`Stages for ${group.name}`}
                    className="shrink-0 rounded px-1 text-muted hover:text-text hover:underline">Stages</a>
                </div>
                <div className="space-y-0.5">
                  {group.activeSessions.map((session) => (
                    <SessionItem
                      key={session.id}
                      session={session}
                      now={now}
                      selected={session.id === activeSessionId}
                      menuOpen={rowMenu?.sessionId === session.id}
                      onSelect={selectSession}
                      onOpenMenu={openMenu}
                      onToggleMenu={toggleMenu}
                    />
                  ))}
                </div>
                {group.doneSessions.length > 0 && (
                  <div data-testid="done-group" data-repo={group.repo} className="mt-1">
                    <button
                      type="button"
                      data-testid="done-group-toggle"
                      aria-expanded={!folded}
                      disabled={Boolean(query)}
                      onClick={() => toggleDoneGroup(group.repo, folded)}
                      className="flex w-full items-center gap-1.5 rounded-[6px] px-2 py-1 text-left text-[11.5px] text-dim hover:bg-panel2/50 hover:text-muted"
                    >
                      <span aria-hidden="true">{folded ? '▸' : '▾'}</span>
                      <span>Done</span>
                      <span className="ml-auto font-mono text-[10.5px]">
                        {group.doneSessions.length}
                      </span>
                    </button>
                    {!folded && (
                      <div data-testid="done-group-list" className="mt-0.5 space-y-0.5">
                        {group.doneSessions.map((session) => (
                          <SessionItem
                            key={session.id}
                            session={session}
                            now={now}
                            selected={session.id === activeSessionId}
                            menuOpen={rowMenu?.sessionId === session.id}
                            onSelect={selectSession}
                            onOpenMenu={openMenu}
                            onToggleMenu={toggleMenu}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </nav>

      <QuotaBlock />

      <div className="border-t border-line px-3.5 py-3 text-[11.5px] text-muted">
        {updating && (
          <div data-testid="update-indicator" role="status" className="mb-2 flex items-center gap-1.5 text-accent">
            <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-accent" />
            <span>Updating…</span>
          </div>
        )}
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5">
            <span
              data-testid="connection-dot"
              data-state={connectionState}
              aria-label={CONNECTION_LABEL[connectionState]}
              className={`inline-block h-2 w-2 rounded-full ${CONNECTION_DOT_CLASS[connectionState]}`}
            />
            <span>{CONNECTION_LABEL[connectionState]}</span>
          </span>
          <button
            type="button"
            onClick={onToggleSettings}
            aria-label="Settings"
            title="Settings"
            aria-pressed={settingsOpen}
            className={`inline-flex h-6 w-6 items-center justify-center rounded-[6px] border text-[13px] ${
              settingsOpen
                ? 'border-accent bg-panel2 text-text'
                : 'border-transparent text-muted hover:border-line2 hover:bg-panel2 hover:text-text'
            }`}
          >
            ⚙
          </button>
        </div>
      </div>

      {rowMenu && menuSession && (
        <div
          ref={menuRef}
          role="menu"
          data-testid="session-row-menu"
          aria-label={`Actions for ${menuSession.title || 'Untitled session'}`}
          style={{ left: clampedMenuX, top: clampedMenuY }}
          className="fixed z-50 w-[160px] rounded-[8px] border border-line2 bg-panel2 p-1 shadow-lg"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => { setRowMenu(null); setRenameSession(menuSession); }}
            className="flex w-full items-center rounded-[6px] px-2.5 py-1.5 text-left text-[12.5px] text-text hover:bg-panel"
          >
            Rename…
          </button>
          {menuSession.doneAt === null ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => void handleSessionAction('markDone', menuSession)}
              className="flex w-full items-center rounded-[6px] px-2.5 py-1.5 text-left text-[12.5px] text-text hover:bg-panel"
            >
              Mark as done
            </button>
          ) : (
            <button
              type="button"
              role="menuitem"
              onClick={() => handleReopen(menuSession)}
              className="flex w-full items-center rounded-[6px] px-2.5 py-1.5 text-left text-[12.5px] text-text hover:bg-panel"
            >
              Reopen
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            onClick={() => void handleSessionAction('delete', menuSession)}
            className="flex w-full items-center rounded-[6px] px-2.5 py-1.5 text-left text-[12.5px] text-err hover:bg-panel"
          >
            Delete…
          </button>
        </div>
      )}

      {renameSession && <RenameSessionDialog key={renameSession.id} session={renameSession} onClose={closeRename} />}

      {dialogState && (
        <SessionActionDialog
          session={dialogState.session}
          plan={dialogState.plan}
          onCancel={() => setDialogState(null)}
          onConfirm={handleDialogConfirm}
        />
      )}
    </aside>
  );
}
