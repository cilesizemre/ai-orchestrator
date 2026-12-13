import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defaultNotificationSettings,
  type Activity,
  type LoggedEvent,
  type PlanView,
  type QuotaView,
  type SessionMeta,
  type StageView,
  type Subscription,
} from '../../shared/types.js';
import { SessionPanel } from '../../web/panel/SessionPanel.js';
import { useAppStore } from '../../web/state/store.js';

const TEAM: SessionMeta['team'] = {
  coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto' },
  implementers: [{ backend: 'deepseek', maxEffort: 'high' }],
};

const QUOTA: QuotaView = {
  agy: [],
  agyError: null,
  claude: [
    {
      subscriptionId: 'claude',
      name: 'Claude · Personal',
      rows: [{ key: 'five_hour', label: '5h', leftPct: 68, reset: null }],
      error: null,
    },
    {
      subscriptionId: 'claude-work',
      name: 'Claude · Work',
      rows: [{ key: 'five_hour', label: '5h', leftPct: 21, reset: null }],
      error: null,
    },
  ],
  show: { agy: true, opencode: true, deepseek: true },
  opencodeMonthUsd: null,
  opencodeLimitHitAt: null,
  checkedAt: '2026-11-27T10:00:00.000Z',
};

const SUBSCRIPTIONS: Subscription[] = [
  {
    id: 'claude',
    name: 'Claude · Personal',
    backend: 'claude',
    enabled: true,
    isDefault: true,
    configDir: '~/.claude-personal',
    preLaunchCommand: null,
    env: {},
    models: null,
    showQuota: true,
  },
  {
    id: 'claude-work',
    name: 'Claude · Work',
    backend: 'claude',
    enabled: true,
    isDefault: false,
    configDir: '~/.claude-work',
    preLaunchCommand: null,
    env: {},
    models: null,
    showQuota: true,
  },
];

function makeSession(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    title: 'OAuth Middleware',
    repo: '/tmp/repo',
    checkout: { kind: 'current', path: '/tmp/repo', branch: 'main' },
    team: TEAM,
    mode: 'auto',
    acpSessionId: 'acp-1',
    status: 'idle',
    createdAt: '2026-11-27T10:00:00.000Z',
    updatedAt: '2026-11-27T10:05:00.000Z',
    doneAt: null,
    ...overrides,
  };
}

function makeEvent(
  seq: number,
  dir: 'in' | 'out' | 'app',
  kind: string,
  payload: unknown,
  at = `2026-11-27T10:00:${String(seq).padStart(2, '0')}.000Z`,
): LoggedEvent {
  return { seq, at, dir, kind, payload };
}

function makeStage(): StageView {
  return {
    id: 'st-oauth',
    repo: '/tmp/repo',
    title: 'Add OAuth middleware',
    task: null,
    status: 'ok',
    reason: null,
    skipped: [],
    rounds: [
      {
        n: 1,
        backend: 'claude',
        model: 'sonnet-4',
        effort: { requested: 'high', applied: 'medium', limit: 'medium', clamped: true },
        overLimit: false,
        score: null,
        status: 'quota',
        costUsd: 0.1,
        tokens: '4k tokens',
        startedAt: null,
        endedAt: null,
        fallbacks: ['fallback: claude quota -> deepseek'],
      },
      {
        n: 2,
        backend: 'deepseek',
        model: 'deepseek-r1',
        effort: { requested: 'max', applied: 'max', limit: 'high', clamped: false },
        overLimit: true,
        score: null,
        status: 'ok',
        costUsd: 0.08,
        tokens: '12k tokens',
        startedAt: null,
        endedAt: null,
        fallbacks: [],
      },
    ],
    files: [
      { path: 'src/auth/oauth.ts', added: 14, removed: 2, status: 'added', round: 2 },
      { path: 'src/routes/login.ts', added: 4, removed: 2, status: 'modified', round: 2 },
    ],
  };
}

function makeActivity(stage: StageView): Activity {
  return {
    actors: [],
    timeline: [],
    files: [
      {
        path: 'src/auth/oauth.ts',
        added: 14,
        removed: 2,
        status: 'added',
        round: 2,
        actor: 'deepseek',
        actorLabel: 'deepseek · round 2',
        stageId: stage.id,
        applied: true,
      },
      {
        path: 'src/routes/login.ts',
        added: 4,
        removed: 2,
        status: 'modified',
        round: 2,
        actor: 'deepseek',
        actorLabel: 'deepseek · round 2',
        stageId: stage.id,
        applied: true,
      },
    ],
    cost: [
      { backend: 'claude', label: 'claude', costUsd: 0.34, tokens: '18k tokens', rounds: 1 },
      { backend: 'deepseek', label: 'deepseek', costUsd: 0.08, tokens: '42k tokens', rounds: 1 },
    ],
    coordinatorTurns: [
      {
        startedAt: '2026-11-27T10:00:01.000Z',
        endedAt: '2026-11-27T10:01:24.000Z',
        tokens: 123,
        costUsd: 0.33,
      },
    ],
    warnings: [],
    subagents: [
      {
        id: 'sub-1',
        type: 'research',
        model: 'haiku',
        effort: 'low',
        requestedEffort: 'medium',
        startedAt: '2026-11-27T10:01:00.000Z',
      },
    ],
    stages: [stage],
    plan: null,
  };
}

const TWO_TASK_PLAN: PlanView = {
  tasks: [
    { id: '1', title: 'Add parser', done: false },
    { id: '2', title: 'Wire parser', done: false },
  ],
  updatedAt: '2026-11-27T12:00:00Z',
};

function promptEvents(): Record<string, LoggedEvent[]> {
  return {
    s1: [
      makeEvent(1, 'out', 'session/prompt', {
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: 'acp-1', prompt: [{ type: 'text', text: 'Plan it' }] },
      }),
    ],
  };
}

function tasksTileText(): string | null {
  return within(screen.getByTestId('summary-tiles')).getByTestId('tile-tasks').textContent;
}

beforeEach(() => {
  useAppStore.setState({
    sessions: {},
    sessionOrder: [],
    activeSessionId: null,
    eventsBySession: {},
    activityBySession: {},
    stagesById: {},
    stageSessionById: {},
    stageIdByToolCall: {},
    worktreeResultBySession: {},
    quota: QUOTA,
    settings: {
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
      subscriptions: SUBSCRIPTIONS,
      lastTeamByRepo: {},
      sessionProfiles: {},
    },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('SessionPanel', () => {
  it('distinguishes configured and unavailable named implementers in the active team preview', () => {
    render(<SessionPanel sessionId={null} onClose={vi.fn()} newSessionTeam={{
      ...TEAM,
      implementers: [
        { backend: 'claude', subscriptionId: 'claude-work', maxEffort: 'high' },
        { backend: 'claude', subscriptionId: 'claude-deleted', maxEffort: null },
      ],
    }} />);
    const preview = within(screen.getByTestId('active-team-preview'));
    expect(preview.getByTitle('claude@claude-work').textContent).toBe('Claude · Work');
    expect(preview.getByTitle('claude@claude-deleted').textContent).toContain('Claude · claude-deleted');
  });

  it('renders unified empty state and active team preview for brand-new sessions', () => {
    const session = makeSession({ status: 'idle' });
    useAppStore.setState({
      sessions: { s1: session },
      eventsBySession: { s1: [] },
    });

    render(<SessionPanel sessionId="s1" onClose={vi.fn()} newSessionTeam={{ ...TEAM, implementers: [] }} />);

    expect(screen.getByText('Session Summary')).toBeTruthy();
    expect(screen.getByTestId('status-banner').getAttribute('data-status')).toBe('empty');
    expect(screen.getByTestId('panel-empty-state')).toBeTruthy();
    expect(screen.getByTestId('active-team-preview').textContent).toContain('Claude');
    expect(screen.getByTestId('active-team-preview').textContent).toContain('DeepSeek');
    expect(screen.queryByText('No stages yet.')).toBeNull();
    expect(screen.queryByText('No activity yet.')).toBeNull();

    const tabs = screen.getAllByRole('tab').map((el) => el.textContent);
    expect(tabs).toEqual(['Timeline', 'Plan', 'Files', 'Protocol']);
    const timeline = screen.getByRole('tab', { name: 'Timeline' });
    timeline.focus();
    fireEvent.keyDown(timeline, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Plan', selected: true }));
    expect(within(screen.getByRole('tabpanel', { name: 'Plan' })).getByText('No plan tasks yet.')).toBeTruthy();
  });

  it('supports tree timeline collapse/expand, coordinator actions, inline attempts, Files filter/grouping, Protocol, and Cost drawer', () => {
    const stage = makeStage();
    const activity = makeActivity(stage);
    const session = makeSession({ status: 'idle' });
    const events: LoggedEvent[] = [
      makeEvent(1, 'out', 'session/prompt', {
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: 'acp-1', prompt: [{ type: 'text', text: 'Scaffold auth folder' }] },
      }),
      makeEvent(2, 'in', 'session/update', {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'edit-direct',
            kind: 'edit',
            title: 'Edit types.ts',
            status: 'completed',
            rawInput: { file_path: 'src/auth/types.ts' },
          },
        },
      }),
      makeEvent(3, 'out', 'session/prompt', {
        jsonrpc: '2.0',
        id: 2,
        method: 'session/prompt',
        params: { sessionId: 'acp-1', prompt: [{ type: 'text', text: 'Add OAuth middleware' }] },
      }),
      makeEvent(4, 'in', 'session/update', {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'sub-1',
            name: 'Agent',
            title: 'Inspect auth routes',
            status: 'completed',
            rawInput: { description: 'Inspect auth routes', subagent_type: 'research' },
          },
        },
      }),
      makeEvent(5, 'in', 'session/update', {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'stage-call-1',
            kind: 'execute',
            title: 'impl run /tmp/oauth.md',
            status: 'completed',
            rawInput: { command: 'impl run /tmp/oauth.md' },
            rawOutput: 'stage_id: st-oauth\nstatus: ok',
          },
        },
      }),
      makeEvent(6, 'app', 'status', { status: 'idle' }),
    ];

    useAppStore.setState({
      sessions: { s1: session },
      eventsBySession: { s1: events },
      activityBySession: { s1: activity },
      stagesById: { [stage.id]: stage },
    });

    const onViewDiff = vi.fn();
    render(<SessionPanel sessionId="s1" onClose={vi.fn()} onViewDiff={onViewDiff} />);

    expect(screen.getAllByRole('tab').map((el) => el.textContent)).toEqual([
      'Timeline',
      'Plan',
      'Files · 2',
      'Protocol',
    ]);

    // Prompt tree: past prompt collapsed, latest expanded
    const promptNodes = screen.getAllByTestId('prompt-tree-node');
    expect(promptNodes).toHaveLength(2);
    expect(promptNodes[0]!.getAttribute('data-expanded')).toBe('false');
    expect(promptNodes[1]!.getAttribute('data-expanded')).toBe('true');
    expect(promptNodes[0]!.textContent).toContain('direct fix');

    // Coordinator branch collapsed by default; clicking expands subagent
    const coordBranch = within(promptNodes[1]!).getByTestId('coordinator-branch');
    expect(within(coordBranch).queryByText('Inspect auth routes')).toBeNull();
    fireEvent.click(within(coordBranch).getByRole('button'));
    expect(within(coordBranch).getByText('Inspect auth routes')).toBeTruthy();

    // Implementer branch shows inline attempts and over limit highlight
    const implBranch = within(promptNodes[1]!).getByTestId('implementer-branch');
    expect(within(implBranch).getByText('Execution attempts')).toBeTruthy();
    expect(within(implBranch).getByText('Attempt 1')).toBeTruthy();
    expect(within(implBranch).getByText('Attempt 2')).toBeTruthy();
    expect(within(implBranch).getByText('over limit')).toBeTruthy();
    expect(implBranch.querySelector('[data-over-limit="true"]')).not.toBeNull();

    expect(within(implBranch).getByTestId('implementer-usage').textContent).toBe('$0.18');
    expect(within(promptNodes[1]!).queryByTestId('coordinator-usage')).toBeNull();

    const tiles = screen.getByTestId('summary-tiles');
    expect(within(tiles).getByTestId('tile-tasks').textContent).toContain('1 stage');
    expect(within(tiles).getByTestId('tile-files').textContent).toContain('Files (2)');
    expect(within(tiles).getByTestId('tile-files').textContent).toContain('+18 −4');
    expect(within(tiles).getByTestId('tile-cost').textContent).toContain('$0.34');
    expect(within(tiles).getByTestId('tile-cost').textContent).toContain('$0.08');
    expect(within(tiles).getByTestId('tile-cost').textContent).not.toContain('$0.42');
    expect(within(tiles).getByTestId('tile-cost-tokens').textContent).toBe('123 tokens');

    // Inline Diff button triggers onViewDiff
    fireEvent.click(within(implBranch).getByRole('button', { name: 'Diff' }));
    expect(onViewDiff).toHaveBeenCalledWith('st-oauth', 'Add OAuth middleware');

    // Expand all expands the first prompt too
    fireEvent.click(screen.getByRole('button', { name: 'Expand all' }));
    expect(screen.getAllByTestId('prompt-tree-node')[0]!.getAttribute('data-expanded')).toBe('true');
    expect(
      within(screen.getAllByTestId('prompt-tree-node')[0]!).getByTestId('coordinator-usage').textContent,
    ).toBe('1m 23s · 123 tokens · $0.33');

    // Switch to Files tab
    fireEvent.click(screen.getByRole('tab', { name: 'Files · 2' }));
    expect(screen.getByText('2 files changed')).toBeTruthy();
    expect(screen.getAllByText('+18')).toHaveLength(2);
    expect(screen.getAllByText('−4')).toHaveLength(2);
    expect(screen.getAllByTestId('file-task-group')).toHaveLength(1);

    // Toggle to All files and filter
    fireEvent.click(screen.getByRole('button', { name: 'All files' }));
    expect(screen.queryAllByTestId('file-task-group')).toHaveLength(0);
    fireEvent.change(screen.getByLabelText('Filter files'), { target: { value: 'oauth' } });
    expect(screen.getByText('oauth.ts')).toBeTruthy();
    expect(screen.queryByText('login.ts')).toBeNull();

    // Clicking stage-linked file opens diff
    fireEvent.click(screen.getByRole('button', { name: /oauth\.ts/ }));
    expect(onViewDiff).toHaveBeenCalledWith('st-oauth', 'src/auth/oauth.ts');

    fireEvent.click(screen.getByRole('tab', { name: 'Protocol' }));
    expect(screen.getAllByText('received').length).toBeGreaterThan(0);
    expect(screen.getAllByText('sent').length).toBeGreaterThan(0);
    expect(screen.getAllByText('system').length).toBeGreaterThan(0);
    fireEvent.change(screen.getByLabelText('Filter protocol events'), { target: { value: 'system' } });
    expect(screen.getByText('1 of 6 events')).toBeTruthy();

    // Cost footer shows quota snippet & total, and expands drawer
    const costToggle = screen.getByTestId('cost-footer-toggle');
    expect(costToggle.textContent).toContain('Claude · 5h · 68% left');
    expect(costToggle.textContent).toContain('$0.34');
    expect(costToggle.textContent).toContain('$0.08');
    fireEvent.click(costToggle);
    const drawer = screen.getByTestId('cost-drawer');
    expect(drawer.textContent).toContain('Session Cost & Quota');
    expect(drawer.textContent).toContain('Coordinator');
    expect(drawer.textContent).toContain('Coder');
    expect(drawer.textContent).toContain('$0.34');
    expect(drawer.textContent).toContain('$0.08');
  });

  it('opens the cost drawer from the cost tile and keeps a token-only backend separate', () => {
    const stage = makeStage();
    const activity = makeActivity(stage);
    activity.cost = [
      { backend: 'claude', label: 'claude', costUsd: 0.34, tokens: null, rounds: 1 },
      { backend: 'agy', label: 'agy', costUsd: null, tokens: 'in 10, out 5', rounds: 1 },
    ];
    useAppStore.setState({
      sessions: { s1: makeSession() },
      eventsBySession: {
        s1: [
          makeEvent(1, 'out', 'session/prompt', {
            jsonrpc: '2.0',
            id: 1,
            method: 'session/prompt',
            params: { sessionId: 'acp-1', prompt: [{ type: 'text', text: 'Do it' }] },
          }),
        ],
      },
      activityBySession: { s1: activity },
      stagesById: { [stage.id]: stage },
    });

    render(<SessionPanel sessionId="s1" onClose={vi.fn()} />);

    const costTile = screen.getByTestId('tile-cost');
    expect(costTile.textContent).toContain('$0.34');
    expect(costTile.textContent).not.toContain('$0.34+');
    expect(screen.getByTestId('tile-cost-tokens').textContent).toBe('123 tokens');
    expect(screen.queryByTestId('cost-drawer')).toBeNull();
    fireEvent.click(costTile);
    expect(screen.getByTestId('cost-drawer')).toBeTruthy();
  });

  it('shows the quota of the session coordinator subscription', () => {
    const stage = makeStage();
    const activity = makeActivity(stage);
    activity.cost = [{ backend: 'claude', label: 'claude', costUsd: 0.34, tokens: null, rounds: 1 }];
    const team: SessionMeta['team'] = {
      ...TEAM,
      coordinator: { ...TEAM.coordinator, subscriptionId: 'claude-work' },
    };
    useAppStore.setState({
      sessions: { s1: makeSession({ team }) },
      eventsBySession: { s1: [] },
      activityBySession: { s1: activity },
      stagesById: { [stage.id]: stage },
    });

    render(<SessionPanel sessionId="s1" onClose={vi.fn()} />);

    const costToggle = screen.getByTestId('cost-footer-toggle');
    expect(costToggle.textContent).toContain('Claude · 5h · 21% left');
    fireEvent.click(costToggle);
    const drawer = screen.getByTestId('cost-drawer');
    expect(drawer.textContent).toContain('Claude · Work · 5h');
    expect(drawer.textContent).toContain('21% quota left');
    expect(drawer.textContent).not.toContain('68%');
  });

  it('shows an exhausted weekly Claude quota and failed prompt even before any cost is recorded', () => {
    const message = "Internal error: You've hit your weekly limit · resets Dec 5 at 8am";
    useAppStore.setState({
      sessions: { s1: makeSession() },
      eventsBySession: { s1: [
        ...promptEvents().s1!,
        makeEvent(2, 'in', 'rpc.error', { id: 1, error: { message } }),
        makeEvent(3, 'app', 'status', { status: 'idle' }),
      ] },
      quota: { ...QUOTA, claude: [{ ...QUOTA.claude[0]!, rows: [
        { key: 'five_hour', label: '5h', leftPct: 100, reset: null },
        { key: 'seven_day', label: 'weekly', leftPct: 0, reset: null },
      ] }] },
    });

    render(<SessionPanel sessionId="s1" onClose={vi.fn()} />);

    expect(screen.getByText('Last prompt failed')).toBeTruthy();
    expect(screen.getByText(message)).toBeTruthy();
    const coordinator = within(screen.getByTestId('coordinator-branch'));
    fireEvent.click(coordinator.getByRole('button', { name: /Claude · Coordinator Failed/ }));
    expect(coordinator.getByText('Prompt failed')).toBeTruthy();
    expect(coordinator.getByText(message)).toBeTruthy();

    const footer = screen.getByTestId('cost-footer-toggle');
    expect(footer.textContent).toContain('Claude · weekly · 0% left');
    fireEvent.click(footer);
    const drawer = within(screen.getByTestId('cost-drawer'));
    expect(drawer.getAllByText(/quota left$/).map((span) => span.parentElement?.textContent)).toEqual([
      'Claude · Personal · 5h100% quota left',
      'Claude · Personal · weekly0% quota left',
    ]);
  });

  it.each([
    { model: 'sonnet', window: 'weekly Sonnet', leftPct: 5 },
    { model: 'claude-opus-5-5', window: 'weekly Opus 5.5', leftPct: 10 },
    { model: 'fable', window: 'weekly', leftPct: 40 },
  ])('uses only account-wide and applicable model windows for the $model headline', ({ model, window, leftPct }) => {
    const team = { ...TEAM, coordinator: { ...TEAM.coordinator, model } };
    useAppStore.setState({
      sessions: { s1: makeSession({ team }) },
      eventsBySession: promptEvents(),
      quota: { ...QUOTA, claude: [{ ...QUOTA.claude[0]!, rows: [
        { key: 'five_hour', label: '5h', leftPct: null, reset: null },
        { key: 'seven_day', label: 'weekly', leftPct: 40, reset: null },
        { key: 'seven_day_sonnet', label: 'weekly Sonnet', leftPct: 5, reset: null },
        { key: 'model:Opus 5.5', label: 'weekly Opus 5.5', leftPct: 10, reset: null },
      ] }] },
    });

    render(<SessionPanel sessionId="s1" onClose={vi.fn()} />);

    expect(screen.getByTestId('cost-footer-toggle').textContent).toContain(`Claude · ${window} · ${leftPct}% left`);
  });

  it('shows the selected Codex coordinator account quota instead of another account', () => {
    const stage = makeStage();
    const activity = makeActivity(stage);
    activity.cost = [{ backend: 'codex', label: 'codex', costUsd: null, tokens: null, rounds: 1 }];
    const team: SessionMeta['team'] = {
      ...TEAM,
      coordinator: { backend: 'codex', model: 'sol', effort: 'high', mode: 'auto', subscriptionId: 'codex-work' },
    };
    const settings = useAppStore.getState().settings!;
    const codex: Subscription = {
      id: 'codex', name: 'Codex · Personal', backend: 'codex', enabled: true, isDefault: true,
      configDir: null, preLaunchCommand: null, env: {}, models: null, showQuota: true,
    };
    useAppStore.setState({
      settings: { ...settings, subscriptions: [...settings.subscriptions, codex, { ...codex, id: 'codex-work', name: 'Codex · Work', isDefault: false }] },
      quota: {
        ...QUOTA,
        codex: [
          { subscriptionId: 'codex', name: 'Codex · Personal', rows: [{ key: 'five_hour', label: '5h', leftPct: 90, reset: null }], error: null },
          { subscriptionId: 'codex-work', name: 'Codex · Work', rows: [{ key: 'five_hour', label: '5h', leftPct: 17, reset: null }], error: null },
        ],
      },
      sessions: { s1: makeSession({ team }) }, eventsBySession: { s1: [] },
      activityBySession: { s1: activity }, stagesById: { [stage.id]: stage },
    });
    render(<SessionPanel sessionId="s1" onClose={vi.fn()} />);
    const toggle = screen.getByTestId('cost-footer-toggle');
    expect(toggle.textContent).toContain('Codex 17% left');
    fireEvent.click(toggle);
    const drawer = screen.getByTestId('cost-drawer');
    expect(drawer.textContent).toContain('Codex · Work · 5h');
    expect(drawer.textContent).toContain('17% quota left');
    expect(drawer.textContent).not.toContain('90%');
  });

  it('shows only tokens in the cost tile when no backend reports dollars', () => {
    const stage = makeStage();
    stage.rounds = stage.rounds.map((round) => ({ ...round, costUsd: null, tokens: 'in 10, out 5' }));
    const activity = makeActivity(stage);
    activity.cost = [{ backend: 'agy', label: 'agy', costUsd: null, tokens: null, rounds: 1 }];
    useAppStore.setState({
      sessions: { s1: makeSession() },
      eventsBySession: {
        s1: [
          makeEvent(1, 'out', 'session/prompt', {
            jsonrpc: '2.0',
            id: 1,
            method: 'session/prompt',
            params: { sessionId: 'acp-1', prompt: [{ type: 'text', text: 'Do it' }] },
          }),
        ],
      },
      activityBySession: { s1: activity },
      stagesById: { [stage.id]: stage },
    });

    render(<SessionPanel sessionId="s1" onClose={vi.fn()} />);

    const costTile = screen.getByTestId('tile-cost');
    expect(costTile.textContent).toBe('Cost153 tokens');
    expect(screen.queryByTestId('tile-cost-tokens')).toBeNull();
  });

  it('counts planned tasks from the activity plan before any stage runs', () => {
    const activity = makeActivity(makeStage());
    activity.stages = [];
    activity.files = [];
    activity.plan = TWO_TASK_PLAN;
    useAppStore.setState({
      sessions: { s1: makeSession() },
      eventsBySession: promptEvents(),
      activityBySession: { s1: activity },
    });

    render(<SessionPanel sessionId="s1" onClose={vi.fn()} />);

    expect(tasksTileText()).toContain('0 / 2 done');
    fireEvent.click(screen.getByRole('button', { name: /Tasks.*0 \/ 2 done/ }));
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Plan', selected: true }));
    const rows = within(screen.getByRole('list', { name: 'Plan tasks' })).getAllByRole('listitem');
    expect(rows.map((row) => row.textContent)).toEqual(['1Add parserPending', '2Wire parserPending']);
  });

  it('shows every plan task and its exact linked stages with live status', () => {
    const active = {
      ...makeStage(), id: 'st-parser-active', task: '1', status: 'running' as const,
      title: 'Add parser', updatedAt: '2026-11-27T13:10:00.000Z',
    };
    const failed = {
      ...active, id: 'st-parser-failed', status: 'failed' as const, updatedAt: '2026-11-27T13:05:00.000Z',
    };
    const kept = {
      ...active, id: 'st-wiring', task: '2', status: 'kept' as const, title: 'Wire parser',
    };
    const unlinked = { ...kept, id: 'st-other', task: '02', status: 'ok' as const };
    const activity = makeActivity(active);
    activity.stages = [active, failed, unlinked];
    activity.plan = {
      ...TWO_TASK_PLAN,
      tasks: [
        TWO_TASK_PLAN.tasks[0]!,
        { id: '2', title: 'Wire parser', done: true },
        { id: '3', title: 'Update docs', done: true },
      ],
    };
    useAppStore.setState({
      sessions: { s1: makeSession() },
      eventsBySession: promptEvents(),
      activityBySession: { s1: activity },
    });
    useAppStore.getState().upsertStage(kept, 's1');
    useAppStore.getState().upsertStage({ ...failed, id: 'st-other-session' }, 's2');
    const onJumpToStage = vi.fn();
    render(<SessionPanel sessionId="s1" onClose={vi.fn()} onJumpToStage={onJumpToStage} />);

    fireEvent.click(screen.getByRole('button', { name: /Tasks/ }));
    const plan = screen.getByRole('list', { name: 'Plan tasks' });
    const rows = within(plan).getAllByRole('listitem').filter((item) => item.parentElement === plan);
    expect(rows).toHaveLength(3);
    const [parser, wiring, docs] = rows.map((row) => within(row));
    expect(parser!.getByText('1')).toBeTruthy();
    expect(parser!.getByText('Running', { selector: 'li > div > span' })).toBeTruthy();
    expect(wiring!.getByText('Kept for review', { selector: 'li > div > span' })).toBeTruthy();
    expect(docs!.getByText('Done')).toBeTruthy();
    expect(within(plan).queryByText('st-other')).toBeNull();
    expect(within(plan).queryByText('st-other-session')).toBeNull();
    const stages = within(screen.getByRole('list', { name: 'Stages outside the plan' }));
    fireEvent.click(stages.getByRole('button', { name: /st-other Applied/ }));
    expect(onJumpToStage).toHaveBeenCalledWith('st-other');

    const failedLink = parser!.getByRole('button', { name: 'Add parser st-parser-failed Failed' });
    fireEvent.click(failedLink);
    expect(onJumpToStage).toHaveBeenCalledWith('st-parser-failed');

    act(() => useAppStore.getState().handleServerEvent({
      type: 'stage.updated', sessionId: 's1', stageId: active.id, stage: { ...active, status: 'ok' },
    }));
    expect(parser!.getByText('Done')).toBeTruthy();
    expect(parser!.getByRole('button', { name: 'Add parser st-parser-active Applied' })).toBeTruthy();
    expect(tasksTileText()).toContain('2 / 3 done');
    expect(tasksTileText()).toContain('1 stage outside plan');
  });

  it('applies plan.updated to a loaded activity', () => {
    const activity = makeActivity(makeStage());
    activity.stages = [];
    activity.files = [];
    useAppStore.setState({
      sessions: { s1: makeSession() },
      eventsBySession: promptEvents(),
      activityBySession: { s1: activity },
    });
    useAppStore.getState().handleServerEvent({ type: 'plan.updated', sessionId: 's1', plan: TWO_TASK_PLAN });

    render(<SessionPanel sessionId="s1" onClose={vi.fn()} />);

    expect(useAppStore.getState().activityBySession.s1).toEqual({ ...activity, plan: TWO_TASK_PLAN });
    expect(tasksTileText()).toContain('0 / 2 done');
  });

  it('uses the current resume attempt to show linked stage status and task completion', async () => {
    const stage: StageView = {
      ...makeStage(),
      task: '1',
      updatedAt: '2026-11-27T09:59:00Z',
      rounds: makeStage().rounds.map((round) => ({ ...round, startedAt: '2026-11-27T09:58:00Z' })),
    };
    const activity = { ...makeActivity(stage), plan: TWO_TASK_PLAN };
    const events = promptEvents();
    useAppStore.setState({
      sessions: { s1: makeSession() },
      eventsBySession: events,
      activityBySession: { s1: activity },
    });
    render(<SessionPanel sessionId="s1" onClose={vi.fn()} onJumpToStage={vi.fn()} />);
    fireEvent.click(screen.getByTestId('tile-tasks'));
    const planned = within(screen.getByRole('list', { name: 'Plan tasks' }));
    expect(planned.getByText('Done')).toBeTruthy();
    expect(tasksTileText()).toContain('1 / 2 done');

    const update = (values: Record<string, unknown>) => ({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'acp-1', update: { toolCallId: 'resume-oauth', ...values } },
    });
    const resume = makeEvent(2, 'in', 'session/update', update({
      sessionUpdate: 'tool_call',
      kind: 'execute',
      title: 'Resume stage',
      rawInput: { command: 'impl resume st-oauth' },
      status: 'in_progress',
    }));
    act(() => useAppStore.getState().appendSessionEvent('s1', resume));
    expect(await planned.findByRole('button', { name: /st-oauth Running/ })).toBeTruthy();
    expect(planned.getByText('Running', { selector: 'li > div > span' })).toBeTruthy();
    expect(planned.queryByText('Done')).toBeNull();
    expect(tasksTileText()).toContain('0 / 2 done');

    const failure = makeEvent(3, 'in', 'session/update', update({ sessionUpdate: 'tool_call_update', status: 'failed' }));
    act(() => useAppStore.getState().appendSessionEvent('s1', failure));
    expect(await planned.findByRole('button', { name: /st-oauth Failed/ })).toBeTruthy();
    expect(tasksTileText()).toContain('0 / 2 done');
  });

  it('links stages to planned tasks after plan.updated', () => {
    const stage = { ...makeStage(), task: '1' };
    const activity = makeActivity(stage);
    useAppStore.setState({
      sessions: { s1: makeSession() },
      eventsBySession: promptEvents(),
      activityBySession: { s1: activity },
      stagesById: { [stage.id]: stage },
    });
    useAppStore.getState().handleServerEvent({ type: 'plan.updated', sessionId: 's1', plan: TWO_TASK_PLAN });

    render(<SessionPanel sessionId="s1" onClose={vi.fn()} />);

    expect(tasksTileText()).toContain('1 / 2 done');
  });

  it('shows session stages when plan.updated clears the plan', () => {
    const stage = makeStage();
    const activity = makeActivity(stage);
    activity.plan = TWO_TASK_PLAN;
    useAppStore.setState({
      sessions: { s1: makeSession() },
      eventsBySession: promptEvents(),
      activityBySession: { s1: activity },
      stagesById: { [stage.id]: stage },
    });
    useAppStore.getState().handleServerEvent({ type: 'plan.updated', sessionId: 's1', plan: null });

    render(<SessionPanel sessionId="s1" onClose={vi.fn()} />);

    expect(tasksTileText()).toContain('1 stage');
    fireEvent.click(screen.getByTestId('tile-tasks'));
    const panel = within(screen.getByRole('tabpanel', { name: 'Plan' }));
    expect(panel.getByText('No plan tasks yet.')).toBeTruthy();
    expect(within(panel.getByRole('list', { name: 'Session stages' })).getByText(stage.title)).toBeTruthy();
    expect(panel.queryByRole('list', { name: 'Plan tasks' })).toBeNull();
  });

  it('ignores plan.updated for a session without a loaded activity', () => {
    const before = useAppStore.getState();
    before.handleServerEvent({ type: 'plan.updated', sessionId: 's1', plan: TWO_TASK_PLAN });

    const after = useAppStore.getState();
    expect(after).toBe(before);
    expect(after.activityBySession).toEqual({});
  });

  it('hides the summary tiles before the first prompt', () => {
    useAppStore.setState({
      sessions: { s1: makeSession() },
      eventsBySession: { s1: [] },
    });
    render(<SessionPanel sessionId="s1" onClose={vi.fn()} />);
    expect(screen.queryByTestId('summary-tiles')).toBeNull();
  });

  it('wires Jump to approval, Reconnect, and Open Protocol actions on StatusBanner', () => {
    const waitingSession = makeSession({ status: 'waiting' });
    useAppStore.setState({
      sessions: { s1: waitingSession },
      eventsBySession: {
        s1: [
          makeEvent(1, 'out', 'session/prompt', {
            jsonrpc: '2.0',
            id: 1,
            method: 'session/prompt',
            params: { sessionId: 'acp-1', prompt: [{ type: 'text', text: 'Run tests' }] },
          }),
          makeEvent(2, 'app', 'permission.request', {
            permissionId: 'perm-99',
            toolCall: { title: 'Run shell', kind: 'execute', rawInput: { command: 'npm test' } },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
          }),
        ],
      },
    });

    const onJump = vi.fn();
    const { rerender } = render(
      <SessionPanel sessionId="s1" onClose={vi.fn()} onJumpToApproval={onJump} />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Jump to approval →' }));
    expect(onJump).toHaveBeenCalledWith('perm-99');

    // Switch to disconnected state
    useAppStore.setState({
      sessions: { s1: makeSession({ status: 'disconnected' }) },
    });
    const onReconnect = vi.fn();
    rerender(<SessionPanel sessionId="s1" onClose={vi.fn()} onReconnect={onReconnect} />);

    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    expect(onReconnect).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Open Protocol →' }));
    expect(screen.getByRole('tab', { name: 'Protocol' }).getAttribute('aria-selected')).toBe('true');
  });
});
