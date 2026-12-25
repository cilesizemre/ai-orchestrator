import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defaultNotificationSettings,
  type FileDiff,
  type SessionMeta,
  type Settings,
  type StagePatchResponse,
} from '../../shared/types.js';
import { ChatView } from '../../web/chat/ChatView.js';
import { DiffView } from '../../web/diff/DiffView.js';
import { SettingsView } from '../../web/settings/SettingsView.js';
import { useAppStore } from '../../web/state/store.js';
import { TEST_AUTH_TOKEN } from './authTokenSetup.js';

const TEAM: SessionMeta['team'] = {
  coordinator: {
    backend: 'claude',
    model: 'claude-opus-4-6-extremely-long-model-identifier-for-overflow-testing',
    effort: 'high',
    mode: 'auto',
  },
  implementers: [{ backend: 'deepseek', maxEffort: 'high' }],
};

const DEFAULT_SETTINGS: Settings = {
  lastTeam: TEAM,
  lastRepo: '/tmp/repo',
  teamPickerFolded: false,
  theme: 'dark',
  permissionRules: [],
  leftPanelWidth: 240,
  rightPanelWidth: 340,
  sessionActionPrefs: {},
  doneGroupFolded: {},
  notifications: defaultNotificationSettings(),
  subscriptions: [],
  lastTeamByRepo: {},
  sessionProfiles: {},
};

const SAMPLE_FILES: FileDiff[] = [
  {
    path: 'app/web/very/deeply/nested/directory/structure/ComponentWithVeryLongName.tsx',
    oldPath: null,
    status: 'modified',
    added: 2,
    removed: 1,
    binary: false,
    hunks: [
      {
        header: '@@ -1,3 +1,4 @@',
        oldStart: 1,
        oldCount: 3,
        newStart: 1,
        newCount: 4,
        lines: [
          { kind: 'context', text: 'const x = 1;', oldLine: 1, newLine: 1 },
          { kind: 'del', text: 'const y = 2;', oldLine: 2, newLine: null },
          {
            kind: 'add',
            text: `const y = "${'very-wide-diff-line-segment-'.repeat(12)}";`,
            oldLine: null,
            newLine: 2,
          },
          { kind: 'add', text: 'const z = 3;', oldLine: null, newLine: 3 },
        ],
      },
    ],
  },
];

function resetStore(): void {
  useAppStore.setState({
    sessions: {},
    sessionOrder: [],
    activeSessionId: null,
    eventsBySession: {},
    activityBySession: {},
    loadedSessions: {},
    stagesById: {},
    stageIdByToolCall: {},
    worktreeResultBySession: {},
    worktreeErrorBySession: {},
    requests: {},
    draftByView: {},
    errorByView: {},
    lastError: null,
    settings: DEFAULT_SETTINGS,
  });
}

function makeLongSession(): SessionMeta {
  return {
    id: 's-long',
    title:
      'Fix layout overflow when diff panel is open alongside long session titles and branch names in header',
    repo: '/tmp/repo',
    checkout: {
      kind: 'current',
      path: '/tmp/repo',
      branch: 'feature/extremely-long-branch-name-that-used-to-push-summary-button-off-screen-12345',
    },
    team: TEAM,
    mode: 'auto',
    acpSessionId: 'acp-long',
    status: 'idle',
    createdAt: '2026-11-27T10:00:00.000Z',
    updatedAt: '2026-11-27T10:05:00.000Z',
    doneAt: null,
  };
}

function installFetchMock(): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/api/stages/') && url.endsWith('/patch')) {
      const payload: StagePatchResponse = {
        stageId: 'st-1',
        raw: '',
        files: SAMPLE_FILES,
      };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.endsWith('/api/settings')) {
      return new Response(JSON.stringify(DEFAULT_SETTINGS), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify([]), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
}

beforeEach(() => {
  resetStore();
  installFetchMock();
});

afterEach(() => {
  cleanup();
  resetStore();
  vi.restoreAllMocks();
});

describe('DiffPanel and right panel toggle', () => {
  it('renders DiffView with a very long title and file diff and closes via button or Escape', async () => {
    const onClose = vi.fn();
    const longTitle =
      'Stage 2: Refactor deeply nested layout containers and diff header truncation across extraordinarily wide titles';

    render(<DiffView stageId="st-1" title={longTitle} onClose={onClose} />);

    expect(await screen.findByText(SAMPLE_FILES[0]!.path)).toBeTruthy();
    expect(screen.getByTitle(longTitle)).toBeTruthy();

    const closeBtn = screen.getByTestId('diff-close');
    expect(closeBtn.getAttribute('title')).toBe('Close diff (Esc)');

    fireEvent.click(closeBtn);
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('resizes and closes diff panel in ChatView and toggles Summary even with long title and branch', async () => {
    const session = makeLongSession();
    useAppStore.setState({
      sessions: { [session.id]: session },
      eventsBySession: { [session.id]: [] },
    });

    const onToggleRight = vi.fn();
    const onDiffStageChange = vi.fn();

    render(
      <ChatView
        sessionId={session.id}
        rightOpen={false}
        onToggleRight={onToggleRight}
        diffStage={{ stageId: 'st-1', title: 'Stage 1: Very long stage diff title for testing' }}
        onDiffStageChange={onDiffStageChange}
      />,
    );

    expect(await screen.findByText(SAMPLE_FILES[0]!.path)).toBeTruthy();

    const diffPanel = screen.getByTestId('diff-panel');
    const resizeHandle = screen.getByTestId('resize-diff');
    const closeBtn = screen.getByTestId('diff-close');

    const initialWidth = Number.parseInt(diffPanel.style.width, 10);
    expect(initialWidth).toBeGreaterThan(0);

    fireEvent.pointerDown(resizeHandle, { clientX: 500, button: 0 });
    fireEvent.pointerMove(window, { clientX: 400 });
    fireEvent.pointerUp(window, { clientX: 400 });

    const widenedWidth = Number.parseInt(diffPanel.style.width, 10);
    expect(widenedWidth).toBeGreaterThan(initialWidth);

    fireEvent.pointerDown(resizeHandle, { clientX: 400, button: 0 });
    fireEvent.pointerMove(window, { clientX: 540 });
    fireEvent.pointerUp(window, { clientX: 540 });

    const narrowedWidth = Number.parseInt(diffPanel.style.width, 10);
    expect(narrowedWidth).toBeLessThan(widenedWidth);

    fireEvent.doubleClick(resizeHandle);
    const resetWidth = Number.parseInt(diffPanel.style.width, 10);
    expect(resetWidth).toBe(initialWidth);

    onDiffStageChange.mockClear();
    fireEvent.click(closeBtn);
    expect(onDiffStageChange).toHaveBeenCalledTimes(1);
    expect(onDiffStageChange).toHaveBeenCalledWith(null);

    const summaryBtn = screen.getByTestId('toggle-right-panel');
    expect(summaryBtn.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(summaryBtn);
    expect(onToggleRight).toHaveBeenCalledTimes(1);
  });

  it('renders Summary toggle in SettingsView when onToggleRight is provided and calls it on click', async () => {
    const onClose = vi.fn();
    const onToggleRight = vi.fn();

    render(<SettingsView onClose={onClose} rightOpen={false} onToggleRight={onToggleRight} />);

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith('/api/settings', { headers: { Authorization: `Bearer ${TEST_AUTH_TOKEN}` } });
    });

    const toggleBtn = screen.getByTestId('toggle-right-panel');
    expect(toggleBtn.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(toggleBtn);
    expect(onToggleRight).toHaveBeenCalledTimes(1);
  });
});
