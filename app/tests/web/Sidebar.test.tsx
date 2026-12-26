import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defaultNotificationSettings,
  type ProviderQuotaAccount,
  type QuotaView,
  type SessionMeta,
  type SessionStatus,
  type Settings,
  type WorktreeStatus,
} from '../../shared/types.js';
import { pushEscapeLayer } from '../../web/layout/escapeStack.js';
import { Sidebar } from '../../web/sidebar/Sidebar.js';
import { useAppStore } from '../../web/state/store.js';
import { wsClient } from '../../web/state/wsClient.js';

function makeSession(
  id: string,
  repo: string,
  status: SessionStatus,
  createdAt: string,
  title: string,
  overrides: Partial<SessionMeta> = {},
): SessionMeta {
  return {
    id,
    title,
    repo,
    checkout: { kind: 'current', path: repo, branch: `branch-${id}` },
    team: {
      coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto' },
      implementers: [{ backend: 'opencode', maxEffort: 'high' }],
    },
    mode: 'auto',
    acpSessionId: `acp-${id}`,
    status,
    createdAt,
    updatedAt: createdAt,
    doneAt: null,
    ...overrides,
  };
}

function makeSettings(overrides: Partial<Settings> = {}): Settings {
  return {
    lastTeam: null,
    lastRepo: null,
    teamPickerFolded: false,
    theme: 'dark',
    permissionRules: [],
    leftPanelWidth: 260,
    rightPanelWidth: 340,
    sessionActionPrefs: {},
    doneGroupFolded: {},
    notifications: defaultNotificationSettings(),
    subscriptions: [],
    lastTeamByRepo: {},
    sessionProfiles: {},
    ...overrides,
  };
}

const QUOTA: QuotaView = {
  agy: [
    { group: 'Gemini Models', bucket: 'Five Hour Limit Remaining', leftPct: 64, reset: null, disabled: false },
    { group: 'Claude and GPT models', bucket: 'Weekly Limit Remaining', leftPct: null, reset: null, disabled: false },
  ],
  agyError: null,
  claude: [
    {
      subscriptionId: 'claude',
      name: 'Claude · Personal',
      rows: [
        { key: 'five_hour', label: '5h', leftPct: 82, reset: '2026-11-26T19:00:00.000Z' },
        { key: 'seven_day', label: 'weekly', leftPct: 45, reset: null },
      ],
      error: null,
    },
  ],
  show: { agy: true, opencode: true, deepseek: true },
  opencodeMonthUsd: 4.1,
  opencodeLimitHitAt: null,
  checkedAt: '2026-11-26T15:00:00.000Z',
};

const OPEN_CODE_GO: ProviderQuotaAccount = {
  subscriptionId: 'opencode',
  name: 'OpenCode Go',
  rows: [
    { key: 'rolling', label: '5h', leftPct: 100, reset: null },
    { key: 'weekly', label: 'weekly', leftPct: 100, reset: '2026-12-07T00:00:00.000Z' },
    { key: 'monthly', label: 'monthly', leftPct: 50, reset: '2026-12-24T12:00:00.000Z' },
  ],
  error: null,
};

function renderSidebar(onSelectSession = vi.fn()) {
  render(
    <Sidebar
      activeSessionId={null}
      settingsOpen={false}
      onNewSession={vi.fn()}
      onSelectSession={onSelectSession}
      onToggleSettings={vi.fn()}
    />,
  );
  return onSelectSession;
}

beforeEach(() => {
  useAppStore.getState().setSessions([
    makeSession('a1', '/w/alpha', 'running', '2026-11-26T10:00:00.000Z', 'Alpha old'),
    makeSession('b1', '/w/beta', 'waiting', '2026-11-26T11:00:00.000Z', 'Beta one'),
    makeSession('a2', '/w/alpha', 'idle', '2026-11-26T12:00:00.000Z', 'Alpha new'),
    makeSession('c1', '/other/alpha', 'error', '2026-11-26T09:00:00.000Z', 'Other alpha'),
  ]);
  useAppStore.setState({ quota: null, settings: null, activeSessionId: null });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Sidebar', () => {
  it('groups sessions by repo path, newest first', () => {
    renderSidebar();
    const groups = screen.getAllByRole('group');
    expect(groups.map((group) => group.getAttribute('data-repo'))).toEqual(['/w/alpha', '/w/beta', '/other/alpha']);
    const alphaTitles = within(groups[0]!)
      .getAllByTestId('session-item')
      .map((item) => item.getAttribute('data-session-id'));
    expect(alphaTitles).toEqual(['a2', 'a1']);
    expect(within(groups[0]!).getByRole('link', { name: 'Stages for alpha' }).getAttribute('href'))
      .toBe('#/settings/stages?repo=%2Fw%2Falpha');
  });

  it('shows status dots, title and branch', () => {
    renderSidebar();
    const statusOf = (id: string) =>
      screen
        .getAllByTestId('session-item')
        .find((item) => item.getAttribute('data-session-id') === id)
        ?.querySelector('[data-testid="session-dot"]');
    expect(statusOf('a1')?.className).toContain('bg-accent');
    expect(statusOf('b1')?.className).toContain('bg-warn');
    expect(statusOf('a2')?.className).toContain('bg-dim');
    expect(statusOf('c1')?.className).toContain('bg-err');
    expect(screen.getByText('Beta one')).toBeTruthy();
    expect(screen.getByText(/branch-b1 · waiting for you/)).toBeTruthy();
  });

  it('distinguishes duplicate titles by time and exposes the original task and Rename action', () => {
    const now = Date.parse('2026-11-26T12:00:00.000Z');
    vi.spyOn(Date, 'now').mockReturnValue(now);
    useAppStore.getState().setSessions([
      makeSession('new', '/w/alpha', 'idle', '2026-11-26T11:48:00.000Z', 'Fix retries', { promptPreview: 'Retry billing jobs' }),
      makeSession('old', '/w/alpha', 'idle', '2026-11-26T10:00:00.000Z', 'Fix retries'),
    ]);
    renderSidebar();
    const [newer, older] = screen.getAllByTestId('session-item');
    expect(newer!.querySelector('time')?.textContent).toBe('12m');
    expect(older!.querySelector('time')?.textContent).toBe('2h');
    expect(newer!.title).toBe('Fix retries\nRetry billing jobs');
    expect(older!.title).toBe('Fix retries');
    expect(within(newer!).getByText('Retry billing jobs')).toBeTruthy();
    expect(screen.queryByRole('searchbox')).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: 'Actions for Fix retries' })[0]!);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename…' }));
    const dialog = screen.getByRole('dialog', { name: 'Rename session' });
    expect((within(dialog).getByRole('textbox', { name: 'Session title' }) as HTMLInputElement).value).toBe('Fix retries');
  });

  it('filters completed and current sessions by title, prompt, repo and branch above eight sessions', () => {
    const createdAt = '2026-11-26T10:00:00.000Z';
    const sessions = Array.from({ length: 8 }, (_, index) =>
      makeSession(`active-${index}`, '/w/alpha', 'idle', createdAt, `Current task ${index}`));
    const done = makeSession('done', '/w/beta', 'idle', createdAt, 'Fix retries', {
      doneAt: createdAt, promptPreview: 'Retry billing jobs',
    });
    useAppStore.getState().setSessions([...sessions, done]);
    renderSidebar();
    const filter = screen.getByRole('searchbox', { name: 'Filter sessions' });
    expect(screen.getAllByTestId('session-item')).toHaveLength(8);
    for (const value of ['BILLING', 'Fix retries', '/w/beta', 'branch-done']) {
      fireEvent.change(filter, { target: { value } });
      expect(screen.getAllByTestId('session-item').map((item) => item.getAttribute('data-session-id'))).toEqual(['done']);
    }
    fireEvent.change(filter, { target: { value: 'unknown task' } });
    expect(screen.getByText('No matching sessions.')).toBeTruthy();
    fireEvent.change(filter, { target: { value: '' } });
    expect(screen.getAllByTestId('session-item')).toHaveLength(8);
  });

  it('opens an idle session on select, but not a live one', () => {
    const send = vi.spyOn(wsClient, 'send').mockReturnValue('req-1');
    const onSelect = renderSidebar();

    fireEvent.click(screen.getByRole('button', { name: /^Alpha new/ }));
    expect(send).toHaveBeenCalledWith({ type: 'session.open', sessionId: 'a2' });
    expect(onSelect).toHaveBeenLastCalledWith('a2');

    send.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /^Beta one/ }));
    expect(send).not.toHaveBeenCalled();
    expect(onSelect).toHaveBeenLastCalledWith('b1');
  });

  it('keeps the error of an idle session when the user opens it', () => {
    vi.spyOn(wsClient, 'send').mockReturnValue('open-1');
    useAppStore.setState({ errorByView: { a2: 'Checkout is already in use' } });
    renderSidebar();

    fireEvent.click(screen.getByRole('button', { name: /^Alpha new/ }));
    expect(useAppStore.getState().errorByView).toEqual({ a2: 'Checkout is already in use' });
  });

  it('keeps Escape on the open quota popover when a provider section folds', () => {
    useAppStore.setState({ quota: QUOTA });
    renderSidebar();
    const details = screen.getByTestId('quota-details');
    const hidePopover = vi.fn();
    Object.defineProperty(details, 'hidePopover', { value: hidePopover });
    const toggle = (newState: 'open' | 'closed') => {
      const event = new Event('toggle');
      Object.defineProperty(event, 'newState', { value: newState });
      return event;
    };
    const stopTurn = vi.fn();
    const removeBase = pushEscapeLayer(stopTurn, true);
    try {
      fireEvent(details, toggle('open'));
      fireEvent(within(details).getByTestId('quota-provider-agy'), toggle('closed'));
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(hidePopover).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(screen.getByRole('button', { name: /View limits/i }));
      expect(stopTurn).not.toHaveBeenCalled();
    } finally {
      removeBase();
    }
  });

  it('shows a compact quota summary with grouped details, short labels and tooltips', () => {
    useAppStore.setState({ quota: QUOTA });
    renderSidebar();
    const block = screen.getByTestId('quota-block');
    const trigger = within(block).getByRole('button', { name: /View limits/ });
    const details = within(block).getByTestId('quota-details');
    expect(trigger.textContent).toContain('Some limits unavailable');
    expect(trigger.getAttribute('popovertarget')).toBe(details.id);
    expect(details.getAttribute('popover')).toBe('auto');
    const agy = within(details).getByTestId('quota-provider-agy');
    expect(agy.hasAttribute('open')).toBe(true);
    expect(within(agy).getAllByTestId('quota-agy-row')).toHaveLength(2);
    expect(within(agy).getByText('Gemini')).toBeTruthy();
    expect(within(agy).getByTitle('Gemini Models · Five Hour Limit Remaining').textContent).toBe('5h');
    expect(within(agy).getByText('Claude/GPT')).toBeTruthy();
    expect(within(agy).getByTitle('Claude and GPT models · Weekly Limit Remaining').textContent).toBe('weekly');
    expect(within(agy).getByText('64% left')).toBeTruthy();
    expect(within(agy).getByText('Unknown')).toBeTruthy();

    const claudeProvider = within(details).getByTestId('quota-provider-claude');
    fireEvent.click(within(claudeProvider).getByText('Claude', { exact: true }));
    expect(agy.hasAttribute('open')).toBe(false);
    expect(claudeProvider.hasAttribute('open')).toBe(true);
    const claude = within(claudeProvider).getByTestId('quota-claude-account');
    expect(within(claude).getAllByTestId('quota-claude-row')).toHaveLength(2);
    expect(within(claude).getByTitle('Claude · Personal').textContent).toBe('Personal');
    expect(within(claude).getByTitle('Claude · Personal · 5h').textContent).toBe('5h');
    expect(within(claude).getByText('82% left')).toBeTruthy();
    expect(within(claude).getByTitle('Claude · Personal · weekly').textContent).toBe('weekly');
    expect(within(claude).getByText('45% left')).toBeTruthy();

    const opencode = within(details).getByTestId('quota-opencode');
    expect(within(opencode).getByText('Plan limits unavailable')).toBeTruthy();
    expect(within(opencode).getByTitle(/summary\.json/).textContent).toBe('Local monthly estimate $4.10');
    expect(within(details).queryByTestId('quota-opencode-limit')).toBeNull();
    const deepseek = within(details).getByTestId('quota-provider-deepseek');
    expect(within(deepseek).getByText('no live quota (paid per token)')).toBeTruthy();
  });

  it('shows one titled group per claude account', () => {
    useAppStore.setState({
      quota: {
        ...QUOTA,
        claude: [
          QUOTA.claude[0]!,
          {
            subscriptionId: 'work',
            name: 'Claude · Work',
            rows: [{ key: 'five_hour', label: '5h', leftPct: 30, reset: null }],
            error: null,
          },
        ],
      },
    });
    renderSidebar();
    const block = screen.getByTestId('quota-block');
    const groups = within(block).getAllByTestId('quota-claude-account');
    expect(groups).toHaveLength(2);
    expect(within(groups[0]!).getByText('Claude · Personal')).toBeTruthy();
    expect(within(groups[1]!).getByText('Claude · Work')).toBeTruthy();
    expect(within(groups[1]!).getByText('5h')).toBeTruthy();
    expect(within(groups[1]!).getByTitle('Claude · Work · 5h')).toBeTruthy();
    expect(within(groups[1]!).getByText('30% left')).toBeTruthy();
    expect(within(block).getAllByTestId('quota-claude-row')).toHaveLength(3);
  });

  it('keeps Codex account quotas and unavailable accounts separate', () => {
    useAppStore.setState({
      quota: {
        ...QUOTA,
        codex: [
          { subscriptionId: 'codex-personal', name: 'Codex · Personal', rows: [{ key: 'five_hour', label: 'codex · 5h', leftPct: 72, reset: null }], error: null },
          { subscriptionId: 'codex-work', name: 'Codex · Work', rows: [], error: 'Not logged in' },
        ],
      },
    });
    renderSidebar();
    const groups = screen.getAllByTestId('quota-codex-account');
    expect(groups).toHaveLength(2);
    expect(within(groups[0]!).getByText('Codex · Personal')).toBeTruthy();
    expect(within(groups[0]!).getByText('72% left')).toBeTruthy();
    expect(within(groups[1]!).getByText('Codex · Work')).toBeTruthy();
    const unavailable = within(groups[1]!).getByTestId('quota-codex-unavailable');
    expect(unavailable.textContent).toBe('Plan limits unavailable');
    expect(unavailable.getAttribute('title')).toBe('Not logged in');
    expect(screen.getAllByTestId('quota-claude-row')).toHaveLength(2);
  });

  it('shows plan limits unavailable per account with the error as tooltip', () => {
    useAppStore.setState({
      quota: {
        ...QUOTA,
        claude: [
          QUOTA.claude[0]!,
          { subscriptionId: 'work', name: 'Claude · Work', rows: [], error: 'Not logged in' },
        ],
      },
    });
    renderSidebar();
    const unavailable = screen.getByTestId('quota-claude-unavailable');
    expect(unavailable.parentElement?.textContent).toContain('Claude · Work');
    expect(unavailable.textContent).toBe('Plan limits unavailable');
    expect(unavailable.getAttribute('title')).toBe('Not logged in');
    expect(screen.getAllByTestId('quota-claude-row')).toHaveLength(2);
  });

  it('hides agy, opencode and deepseek when their show flag is false', () => {
    useAppStore.setState({
      quota: {
        ...QUOTA,
        agyError: 'impl usage agy failed: boom',
        opencode: [OPEN_CODE_GO],
        show: { agy: false, opencode: false, deepseek: false },
      },
    });
    renderSidebar();
    const block = screen.getByTestId('quota-block');
    expect(within(block).queryAllByTestId('quota-agy-row')).toHaveLength(0);
    expect(within(block).queryByTestId('quota-agy-error')).toBeNull();
    expect(within(block).queryByTestId('quota-opencode')).toBeNull();
    expect(within(block).queryByText('no live quota (paid per token)')).toBeNull();
    expect(within(block).getAllByTestId('quota-claude-row')).toHaveLength(2);
  });

  it('uses live OpenCode Go windows for the provider and omits historical limit events', () => {
    useAppStore.setState({
      quota: {
        ...QUOTA,
        opencode: [OPEN_CODE_GO],
        opencodeLimitHitAt: '2026-11-26T15:00:00.000Z',
      },
    });
    renderSidebar();

    const provider = screen.getByTestId('quota-provider-opencode');
    fireEvent.click(within(provider).getByText('OpenCode', { exact: true }));
    expect(provider.hasAttribute('open')).toBe(true);
    expect(within(provider).getByText('50% monthly')).toBeTruthy();
    const account = within(provider).getByTestId('quota-opencode-account');
    expect(within(account).getByText('OpenCode Go')).toBeTruthy();
    const rows = within(account).getAllByTestId('quota-opencode-row');
    expect(rows.map((row) => row.querySelector('span')?.textContent)).toEqual(['5h', 'weekly', 'monthly']);
    expect(within(account).getAllByText('100% left')).toHaveLength(2);
    expect(within(account).getByText('50% left')).toBeTruthy();
    expect(within(account).getAllByText(/^Resets /)).toHaveLength(2);
    expect(within(provider).queryByText(/Local monthly estimate/)).toBeNull();
    expect(within(provider).queryByTestId('quota-opencode-limit')).toBeNull();
  });

  it('includes live OpenCode Go windows in the compact quota alerts', () => {
    useAppStore.setState({
      quota: {
        ...QUOTA,
        opencode: [{ ...OPEN_CODE_GO, rows: [
          { key: 'rolling', label: '5h', leftPct: 0, reset: null },
          { key: 'weekly', label: 'weekly', leftPct: 8, reset: null },
        ] }],
      },
    });
    renderSidebar();

    expect(screen.getByTestId('quota-summary').textContent).toBe('1 exhausted · 1 low');
  });

  it('labels a previous OpenCode event as history when live Go limits are unavailable', () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-26T18:00:00.000Z'));
    useAppStore.setState({
      quota: {
        ...QUOTA,
        opencode: [{ ...OPEN_CODE_GO, rows: [], error: 'Go quota not available' }],
        opencodeLimitHitAt: '2026-11-26T15:00:00.000Z',
      },
    });
    renderSidebar();
    expect(screen.getByTestId('quota-opencode-unavailable').getAttribute('title')).toBe('Go quota not available');
    const warning = screen.getByTestId('quota-opencode-limit');
    expect(warning.textContent).toBe('Last recorded limit hit 3h ago');
  });

  it('shows disabled for a disabled agy bucket', () => {
    useAppStore.setState({
      quota: {
        ...QUOTA,
        show: { ...QUOTA.show, opencode: false },
        agy: [
          {
            group: 'Claude and GPT models',
            bucket: 'Five Hour Limit Remaining',
            leftPct: 0,
            reset: null,
            disabled: true,
          },
        ],
      },
    });
    renderSidebar();
    const block = screen.getByTestId('quota-block');
    expect(within(block).getByTestId('quota-summary').textContent).toBe('No quota warnings');
    expect(within(block).getByText('Disabled')).toBeTruthy();
    expect(within(block).queryByText('0% left')).toBeNull();
  });

  it('shows the agy error note and a waiting text before the first check', () => {
    renderSidebar();
    expect(screen.getByTestId('quota-summary').textContent).toBe('Checking quota...');
    cleanup();

    useAppStore.setState({ quota: { ...QUOTA, agy: [], agyError: 'impl usage agy failed: agy: missing' } });
    renderSidebar();
    expect(screen.getByTestId('quota-agy-error').textContent).toBe('impl usage agy failed: agy: missing');
  });

  it('shows an updating indicator in the footer while updating is true', () => {
    useAppStore.setState({ updating: false });
    renderSidebar();
    expect(screen.queryByTestId('update-indicator')).toBeNull();
    cleanup();

    useAppStore.setState({ updating: true });
    renderSidebar();
    const indicator = screen.getByTestId('update-indicator');
    expect(indicator.textContent).toContain('Updating…');
  });

  it('renders Done group folded by default, unfolds and persists doneGroupFolded, and respects persisted state', async () => {
    const doneSession = makeSession(
      'a-done',
      '/w/alpha',
      'idle',
      '2026-11-26T08:00:00.000Z',
      'Alpha done',
      { doneAt: '2026-11-26T13:00:00.000Z' },
    );
    useAppStore.getState().setSessions([
      makeSession('a1', '/w/alpha', 'running', '2026-11-26T10:00:00.000Z', 'Alpha active'),
      doneSession,
    ]);

    const updatedSettings = makeSettings({ doneGroupFolded: { '/w/alpha': false } });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(updatedSettings), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    renderSidebar();
    const alphaGroup = screen.getByRole('group', { name: 'alpha' });
    const doneGroup = within(alphaGroup).getByTestId('done-group');
    const toggle = within(doneGroup).getByTestId('done-group-toggle');

    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('Done');
    expect(toggle.textContent).toContain('1');
    expect(within(doneGroup).queryByTestId('done-group-list')).toBeNull();

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/settings',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({ doneGroupFolded: { '/w/alpha': false } }),
        }),
      );
    });
    await waitFor(() => {
      expect(within(doneGroup).getByTestId('done-group-list')).toBeTruthy();
    });
    expect(within(doneGroup).getByText('Alpha done')).toBeTruthy();

    cleanup();
    useAppStore.setState({ settings: updatedSettings });
    renderSidebar();
    const reopenedGroup = screen.getByRole('group', { name: 'alpha' });
    expect(within(reopenedGroup).getByTestId('done-group-toggle').getAttribute('aria-expanded')).toBe('true');
    expect(within(reopenedGroup).getByTestId('done-group-list')).toBeTruthy();
  });

  it('opens row menu from button and contextMenu with correct items for active and done sessions', () => {
    useAppStore.getState().setSessions([
      makeSession('a1', '/w/alpha', 'running', '2026-11-26T10:00:00.000Z', 'Alpha active'),
      makeSession('a-done', '/w/alpha', 'idle', '2026-11-26T08:00:00.000Z', 'Alpha done', {
        doneAt: '2026-11-26T13:00:00.000Z',
      }),
    ]);
    useAppStore.setState({ settings: makeSettings({ doneGroupFolded: { '/w/alpha': false } }) });

    renderSidebar();

    fireEvent.click(screen.getByRole('button', { name: 'Actions for Alpha active' }));
    const activeMenu = screen.getByTestId('session-row-menu');
    expect(within(activeMenu).getByRole('menuitem', { name: 'Mark as done' })).toBeTruthy();
    expect(within(activeMenu).getByRole('menuitem', { name: 'Delete…' })).toBeTruthy();
    expect(within(activeMenu).queryByRole('menuitem', { name: 'Reopen' })).toBeNull();

    const doneItem = screen
      .getAllByTestId('session-item')
      .find((item) => item.getAttribute('data-session-id') === 'a-done');
    expect(doneItem).toBeTruthy();
    fireEvent.contextMenu(doneItem!);

    const doneMenu = screen.getByTestId('session-row-menu');
    expect(within(doneMenu).getByRole('menuitem', { name: 'Reopen' })).toBeTruthy();
    expect(within(doneMenu).getByRole('menuitem', { name: 'Delete…' })).toBeTruthy();
    expect(within(doneMenu).queryByRole('menuitem', { name: 'Mark as done' })).toBeNull();
  });

  it('shows mark as done dialog, sends session.markDone, and persists remembered pref', async () => {
    const wtSession = makeSession('w1', '/w/alpha', 'idle', '2026-11-26T10:00:00.000Z', 'WT task', {
      checkout: {
        kind: 'worktree',
        path: '/w/alpha/.worktrees/ai-wt',
        branch: 'ai/wt',
        base: 'main',
        repo: '/w/alpha',
      },
    });
    useAppStore.getState().setSessions([wtSession]);

    const cleanStatus: WorktreeStatus = {
      isWorktree: true,
      exists: true,
      dirty: false,
      unmerged: false,
      dirtyFiles: [],
      unmergedCommits: 0,
    };
    const updatedSettings = makeSettings({
      sessionActionPrefs: { markDone: { removeWorktree: true } },
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/worktree-status')) {
        return new Response(JSON.stringify(cleanStatus), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/settings' && init?.method === 'PUT') {
        return new Response(JSON.stringify(updatedSettings), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200 });
    });
    const send = vi.spyOn(wsClient, 'send').mockReturnValue('req-1');

    renderSidebar();

    fireEvent.click(screen.getByRole('button', { name: 'Actions for WT task' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Mark as done' }));

    await waitFor(() => {
      expect(screen.getByText('Mark as done?')).toBeTruthy();
    });

    const wtCheckbox = screen.getByLabelText('Also remove the worktree') as HTMLInputElement;
    const rememberCheckbox = screen.getByLabelText('Remember my choice') as HTMLInputElement;
    expect(wtCheckbox.checked).toBe(false);
    expect(rememberCheckbox.checked).toBe(false);

    fireEvent.click(wtCheckbox);
    fireEvent.click(rememberCheckbox);
    fireEvent.click(screen.getByRole('button', { name: 'Mark as done' }));

    expect(send).toHaveBeenCalledWith({
      type: 'session.markDone',
      sessionId: 'w1',
      removeWorktree: true,
    });
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/settings',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({
            sessionActionPrefs: { markDone: { removeWorktree: true } },
          }),
        }),
      );
    });
  });

  it('skips markDone dialog when remembered and clean, but warns and sends force when dirty', async () => {
    const wtSession = makeSession('w1', '/w/alpha', 'idle', '2026-11-26T10:00:00.000Z', 'WT task', {
      checkout: {
        kind: 'worktree',
        path: '/w/alpha/.worktrees/ai-wt',
        branch: 'ai/wt',
        base: 'main',
        repo: '/w/alpha',
      },
    });
    useAppStore.getState().setSessions([wtSession]);
    useAppStore.setState({
      settings: makeSettings({
        sessionActionPrefs: { markDone: { removeWorktree: true } },
      }),
    });

    let currentStatus: WorktreeStatus = {
      isWorktree: true,
      exists: true,
      dirty: false,
      unmerged: false,
      dirtyFiles: [],
      unmergedCommits: 0,
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(JSON.stringify(currentStatus), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const send = vi.spyOn(wsClient, 'send').mockReturnValue('req-1');

    renderSidebar();

    fireEvent.click(screen.getByRole('button', { name: 'Actions for WT task' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Mark as done' }));

    await waitFor(() => {
      expect(send).toHaveBeenCalledWith({
        type: 'session.markDone',
        sessionId: 'w1',
        removeWorktree: true,
      });
    });
    expect(screen.queryByText('Mark as done?')).toBeNull();

    send.mockClear();
    currentStatus = {
      isWorktree: true,
      exists: true,
      dirty: true,
      unmerged: true,
      dirtyFiles: ['src/a.ts', 'src/b.ts'],
      unmergedCommits: 2,
    };

    fireEvent.click(screen.getByRole('button', { name: 'Actions for WT task' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Mark as done' }));

    await waitFor(() => {
      expect(screen.getByTestId('worktree-safety-warning')).toBeTruthy();
    });
    expect(screen.getByTestId('worktree-safety-warning').textContent).toContain('src/a.ts');
    expect(screen.getByTestId('worktree-safety-warning').textContent).toContain('2 commits');

    fireEvent.click(screen.getByRole('button', { name: 'Mark as done' }));
    expect(send).toHaveBeenCalledWith({
      type: 'session.markDone',
      sessionId: 'w1',
      removeWorktree: true,
      force: true,
    });
  });

  it('reopens a done session via wsClient', () => {
    useAppStore.getState().setSessions([
      makeSession('a-done', '/w/alpha', 'idle', '2026-11-26T08:00:00.000Z', 'Alpha done', {
        doneAt: '2026-11-26T13:00:00.000Z',
      }),
    ]);
    useAppStore.setState({ settings: makeSettings({ doneGroupFolded: { '/w/alpha': false } }) });
    const send = vi.spyOn(wsClient, 'send').mockReturnValue('req-1');

    renderSidebar();

    fireEvent.click(screen.getByRole('button', { name: 'Actions for Alpha done' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reopen' }));

    expect(send).toHaveBeenCalledWith({ type: 'session.reopen', sessionId: 'a-done' });
  });

  it('handles delete dialog with worktree checked by default and compact confirm when remembered', async () => {
    const wtSession = makeSession('w1', '/w/alpha', 'idle', '2026-11-26T10:00:00.000Z', 'WT delete', {
      checkout: {
        kind: 'worktree',
        path: '/w/alpha/.worktrees/ai-wt',
        branch: 'ai/wt',
        base: 'main',
        repo: '/w/alpha',
      },
    });
    useAppStore.getState().setSessions([wtSession]);

    const cleanStatus: WorktreeStatus = {
      isWorktree: true,
      exists: true,
      dirty: false,
      unmerged: false,
      dirtyFiles: [],
      unmergedCommits: 0,
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(cleanStatus), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const send = vi.spyOn(wsClient, 'send').mockReturnValue('req-1');

    renderSidebar();

    fireEvent.click(screen.getByRole('button', { name: 'Actions for WT delete' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete…' }));

    await waitFor(() => {
      expect(screen.getByText('Delete this session?')).toBeTruthy();
    });
    const wtCheckbox = screen.getByLabelText('Also remove the worktree') as HTMLInputElement;
    expect(wtCheckbox.checked).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    expect(send).toHaveBeenCalledWith({
      type: 'session.delete',
      sessionId: 'w1',
      removeWorktree: true,
    });

    send.mockClear();
    useAppStore.setState({
      settings: makeSettings({
        sessionActionPrefs: { delete: { removeWorktree: true } },
      }),
    });

    fireEvent.click(screen.getByRole('button', { name: 'Actions for WT delete' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete…' }));

    await waitFor(() => {
      expect(screen.getByText('Delete this session?')).toBeTruthy();
    });
    expect(screen.queryByLabelText('Also remove the worktree')).toBeNull();
    expect(screen.queryByLabelText('Remember my choice')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    expect(send).toHaveBeenCalledWith({
      type: 'session.delete',
      sessionId: 'w1',
      removeWorktree: true,
    });
  });

  it('selects a done session without sending session.open', () => {
    useAppStore.getState().setSessions([
      makeSession('a-done', '/w/alpha', 'idle', '2026-11-26T08:00:00.000Z', 'Alpha done', {
        doneAt: '2026-11-26T13:00:00.000Z',
      }),
    ]);
    useAppStore.setState({ settings: makeSettings({ doneGroupFolded: { '/w/alpha': false } }) });
    const send = vi.spyOn(wsClient, 'send').mockReturnValue('req-1');
    const onSelect = renderSidebar();

    fireEvent.click(screen.getByRole('button', { name: /^Alpha done/ }));

    expect(onSelect).toHaveBeenCalledWith('a-done');
    expect(send).not.toHaveBeenCalled();
  });

  it('drops session and clears activeSessionId on session.deleted server event', () => {
    useAppStore.getState().setActiveSession('a1');
    expect(useAppStore.getState().sessions.a1).toBeTruthy();

    useAppStore.getState().handleServerEvent({ type: 'session.deleted', sessionId: 'a1' });

    expect(useAppStore.getState().sessions.a1).toBeUndefined();
    expect(useAppStore.getState().sessionOrder).not.toContain('a1');
    expect(useAppStore.getState().activeSessionId).toBeNull();
  });
});
