import { describe, expect, it } from 'vitest';
import type {
  Activity,
  LoggedEvent,
  SessionMeta,
  SessionStatus,
  StageView,
} from '../../shared/types.js';
import {
  buildPanelTree,
  derivePanelStatus,
  formatBackendName,
  formatDuration,
  formatElapsedLabel,
  formatTokenTotal,
  formatUsageLine,
} from '../../web/panel/panelTree.js';

function makeSession(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 'sess-1',
    title: 'OAuth session',
    repo: '/tmp/repo',
    checkout: { kind: 'current', path: '/tmp/repo', branch: 'main' },
    team: {
      coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto' },
      implementers: [
        { backend: 'deepseek', maxEffort: 'high' },
        { backend: 'opencode', maxEffort: 'medium' },
      ],
    },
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

function promptEvent(seq: number, text: string, at?: string): LoggedEvent {
  return makeEvent(
    seq,
    'out',
    'session/prompt',
    {
      jsonrpc: '2.0',
      id: seq,
      method: 'session/prompt',
      params: { sessionId: 'acp-1', prompt: [{ type: 'text', text }] },
    },
    at,
  );
}

function updateEvent(seq: number, update: Record<string, unknown>, at?: string): LoggedEvent {
  return makeEvent(
    seq,
    'in',
    'session/update',
    {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'acp-1', update },
    },
    at,
  );
}

function makeStage(overrides: Partial<StageView> = {}): StageView {
  return {
    id: 'st-1',
    repo: '/tmp/repo',
    title: 'Add OAuth middleware',
    task: null,
    status: 'ok',
    reason: null,
    skipped: [],
    rounds: [
      {
        n: 1,
        backend: 'deepseek',
        model: 'deepseek-r1',
        effort: { requested: 'high', applied: 'high', limit: 'high', clamped: false },
        overLimit: false,
        score: null,
        status: 'ok',
        costUsd: 0.08,
        tokens: '12k tokens',
        startedAt: '2026-11-27T10:01:00.000Z',
        endedAt: '2026-11-27T10:02:00.000Z',
        fallbacks: [],
      },
    ],
    files: [
      { path: 'src/auth/oauth.ts', added: 42, removed: 4, status: 'added', round: 1 },
    ],
    ...overrides,
  };
}

describe('panelTree', () => {
  it('keeps a late prompt failure on its own turn when a subsequent prompt runs and succeeds', () => {
    const failedMessage = 'Weekly limit exhausted';
    const events = [
      promptEvent(1, 'First prompt'),
      promptEvent(2, 'Second prompt'),
      makeEvent(3, 'in', 'rpc.error', { id: 1, error: { message: failedMessage } }),
      makeEvent(4, 'in', 'rpc.error', { id: 99, error: { message: 'Unrelated request failed' } }),
      makeEvent(5, 'app', 'permission.answered', { permissionId: 'rule', ruleError: 'Permission rule failure' }),
    ];
    const running = { session: makeSession({ status: 'running' }), events };
    expect(derivePanelStatus(running).title).toBe('Working');
    expect(buildPanelTree(running)).toMatchObject([
      { promptText: 'First prompt', status: 'err', coordinator: {
        status: 'err', actions: [{ status: 'err', detail: failedMessage }],
      } },
      { promptText: 'Second prompt', status: 'running', coordinator: { summary: 'Working…' } },
    ]);

    const finished = {
      session: makeSession(),
      events: [...events, makeEvent(6, 'in', 'rpc.result', { id: 2, result: { stopReason: 'end_turn' } })],
    };
    expect(derivePanelStatus(finished).title).toBe('Ready for next prompt');
    expect(buildPanelTree(finished)[1]?.coordinator).toMatchObject({ summary: 'Responded', status: 'ok' });
  });

  it('labels live named attempts and warns only for the applicable recorded or exact account limit', () => {
    const base = makeStage().rounds[0]!;
    const stage = makeStage({
      status: 'running',
      rounds: [
        { ...base, backend: 'claude', subscriptionId: 'work', effort: { ...base.effort, limit: null } },
        { ...base, n: 2, backend: 'claude', subscriptionId: 'personal', effort: { ...base.effort, limit: undefined } },
        { ...base, n: 3, backend: 'claude', subscriptionId: 'retired', accountName: 'Recorded Account', status: 'running' },
      ],
    });
    const session = makeSession({
      team: {
        coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto' },
        implementers: [
          { backend: 'claude', subscriptionId: 'work', maxEffort: 'low' },
          { backend: 'claude', subscriptionId: 'personal', maxEffort: 'medium' },
        ],
      },
    });
    const input = {
      session,
      events: [promptEvent(1, 'Implement middleware'), updateEvent(2, {
        sessionUpdate: 'tool_call', toolCallId: 'implement', status: 'in_progress',
        rawInput: { command: 'impl resume st-1' },
      })],
      stagesById: { 'st-1': stage },
    };
    const out = derivePanelStatus(input);
    expect(out.detail).toBe('Claude · Recorded Account (Coder) running');
    expect(out.warnings).toEqual([
      'Stage "Add OAuth middleware" round 2 (claude@personal) ran at high, above limit medium',
    ]);
    expect(buildPanelTree(input)[0]?.implementers[0]?.attempts).toMatchObject([
      { subscriptionId: 'work', backendLabel: 'Claude · work', overLimit: false },
      { subscriptionId: 'personal', backendLabel: 'Claude · personal', overLimit: true },
      { subscriptionId: 'retired', backendLabel: 'Claude · Recorded Account', overLimit: false },
    ]);
  });

  it('separates a stopped resume from older rounds and follows the real stage liveness', () => {
    const events = [
      promptEvent(1, 'Resume OAuth', '2026-11-27T10:02:59Z'),
      updateEvent(2, {
        sessionUpdate: 'tool_call', toolCallId: 'resume', status: 'in_progress',
        rawInput: { command: 'impl resume st-1' },
      }, '2026-11-27T10:03:00.540Z'),
      makeEvent(3, 'in', 'rpc.result', { id: 1, result: { stopReason: 'cancelled' } }, '2026-11-27T10:03:05Z'),
    ];
    const previous = makeStage({ status: 'failed', reason: 'child_failed' });
    const input = { session: makeSession(), events, stagesById: { 'st-1': previous } };
    const stoppedNode = buildPanelTree(input)[0]!;
    expect(stoppedNode.collapsedSummary.status).toBe('neutral');
    const stopped = stoppedNode.implementers[0]!;
    expect(stopped).toMatchObject({ statusLabel: 'Stopped', attempts: [], beforeResume: [{ n: 1 }], notices: [] });
    const prechecking = { ...previous, status: 'running' as const, reason: null };
    expect(buildPanelTree({ ...input, stagesById: { 'st-1': prechecking } })[0]!.implementers[0]).toMatchObject({
      status: 'running', toolStopped: true, attempts: [], beforeResume: [{ n: 1 }],
    });
    const current = {
      ...previous,
      status: 'running' as const,
      reason: null,
      rounds: [...previous.rounds, {
        ...previous.rounds[0]!, n: 2, status: 'running' as const, startedAt: '2026-11-27T10:03:00Z',
      }],
    };
    const runningInput = { ...input, stagesById: { 'st-1': current } };
    expect(buildPanelTree(runningInput)[0]!.implementers[0]).toMatchObject({
      status: 'running', toolStopped: true, attempts: [{ n: 2 }], beforeResume: [{ n: 1 }],
    });
    expect(derivePanelStatus(runningInput)).toMatchObject({ kind: 'working', detail: 'DeepSeek (Coder) running' });
    const interrupted = { ...current, status: 'interrupted' as const, nextAction: 'impl workspace st-1 recover' };
    expect(derivePanelStatus({ ...input, stagesById: { 'st-1': interrupted } })).toMatchObject({
      kind: 'attention', detail: 'impl workspace st-1 recover',
    });
  });

  it('shows a new quota summary for a resume that never started another round', () => {
    const events = [
      promptEvent(1, 'Resume OAuth'),
      updateEvent(2, {
        sessionUpdate: 'tool_call', toolCallId: 'resume', status: 'completed',
        rawInput: { command: 'impl resume st-1 --saved-picks' },
      }, '2026-11-27T10:03:00.540Z'),
    ];
    const stage = makeStage({
      status: 'quota', published: false, reason: 'all_quota', exitCode: 9,
      updatedAt: '2026-11-27T10:03:00Z',
      skipped: [{ backend: 'agy', model: 'pro', reason: 'precheck_quota' }],
    });
    const nodes = buildPanelTree({ session: makeSession(), events, stagesById: { 'st-1': stage } });
    expect(nodes[0]!.implementers[0]).toMatchObject({
      statusLabel: 'Quota', attempts: [], beforeResume: [{ n: 1 }], files: [],
      notices: ['Agy (pro) was out of quota.', 'Every implementer pick hit its quota.'],
    });
  });

  it('separates an earlier round when its precise start time precedes the resume in the same second', () => {
    const events = [
      promptEvent(1, 'Resume OAuth'),
      updateEvent(2, {
        sessionUpdate: 'tool_call', toolCallId: 'resume', status: 'in_progress',
        rawInput: { command: 'impl resume st-1' },
      }, '2026-11-27T10:03:00.540Z'),
      makeEvent(3, 'in', 'rpc.result', { id: 1, result: { stopReason: 'cancelled' } }, '2026-11-27T10:03:05Z'),
    ];
    const round = { ...makeStage().rounds[0]!, startedAt: '2026-11-27T10:03:00.010Z' };
    const stage = makeStage({ rounds: [round] });
    const nodes = buildPanelTree({ session: makeSession(), events, stagesById: { 'st-1': stage } });
    expect(nodes[0]!.implementers[0]).toMatchObject({
      statusLabel: 'Stopped', attempts: [], beforeResume: [{ n: 1 }],
    });
  });

  it('formats backend display names and elapsed labels', () => {
    expect(formatBackendName('claude')).toBe('Claude');
    expect(formatBackendName('opencode')).toBe('OpenCode');
    expect(formatBackendName('agy')).toBe('Agy');
    expect(formatBackendName('deepseek')).toBe('DeepSeek');

    const nowSpy = Date.now;
    Date.now = () => Date.parse('2026-11-27T10:04:10.000Z');
    try {
      expect(formatElapsedLabel(undefined, false)).toBe('New');
      expect(formatElapsedLabel(makeSession({ status: 'idle' }), false)).toBe('New');
      expect(formatElapsedLabel(makeSession({ status: 'running' }), true)).toBe('Active · 4m');
      expect(formatElapsedLabel(makeSession({ status: 'idle' }), true)).toBe('Idle · 4m');
      expect(formatElapsedLabel(makeSession({ status: 'disconnected' }), true)).toBe('Disconnected · 4m');
    } finally {
      Date.now = nowSpy;
    }
  });

  it('formats duration, token and usage lines', () => {
    expect(formatDuration(200)).toBe('<1s');
    expect(formatDuration(12_400)).toBe('12s');
    expect(formatDuration(83_000)).toBe('1m 23s');
    expect(formatDuration(3_720_000)).toBe('1h 2m');
    expect(formatTokenTotal(1)).toBe('1 token');
    expect(formatTokenTotal(33123)).toBe('33,123 tokens');
    expect(formatUsageLine({ durationMs: 83_000, tokens: 123, costUsd: 0.33 })).toBe(
      '1m 23s · 123 tokens · $0.33',
    );
    expect(formatUsageLine({ durationMs: null, tokens: 5, costUsd: null })).toBe('5 tokens');
    expect(formatUsageLine({ durationMs: null, tokens: null, costUsd: null })).toBeNull();
  });

  it('attaches coordinator turn usage per prompt and sums implementer attempt usage', () => {
    const stage = makeStage({
      rounds: [
        {
          n: 1,
          backend: 'agy',
          model: 'gemini-4-neon-medium',
          effort: { requested: 'medium', applied: 'medium', limit: 'high', clamped: false },
          overLimit: false,
          score: null,
          status: 'quota',
          costUsd: null,
          tokens: 'tokens: in 100, cache_read 50, out 20, thinking 5',
          startedAt: '2026-11-27T10:01:00.000Z',
          endedAt: '2026-11-27T10:01:30.000Z',
          fallbacks: [],
        },
        {
          n: 2,
          backend: 'deepseek',
          model: 'deepseek-r1',
          effort: { requested: 'high', applied: 'high', limit: 'high', clamped: false },
          overLimit: false,
          score: null,
          status: 'ok',
          costUsd: 0.22,
          tokens: 'tokens deepseek-r1: in 1000, cache_read 0, out 200',
          startedAt: '2026-11-27T10:01:30.000Z',
          endedAt: '2026-11-27T10:02:42.000Z',
          fallbacks: [],
        },
      ],
    });

    const nodes = buildPanelTree({
      session: makeSession({ status: 'idle' }),
      events: [
        promptEvent(1, 'First prompt', '2026-11-27T10:00:01.000Z'),
        promptEvent(2, 'Second prompt', '2026-11-27T10:03:00.000Z'),
      ],
      activity: {
        actors: [],
        timeline: [],
        files: [],
        cost: [],
        coordinatorTurns: [
          {
            startedAt: '2026-11-27T10:00:01.000Z',
            endedAt: '2026-11-27T10:01:24.000Z',
            tokens: 123,
            costUsd: 0.33,
          },
          { startedAt: '2026-11-27T10:03:00.000Z', endedAt: null, tokens: null, costUsd: 0.05 },
        ],
        warnings: [],
        subagents: [],
        stages: [stage],
        plan: null,
      },
    });

    expect(nodes).toHaveLength(2);
    expect(nodes[0]!.coordinatorUsage).toEqual({ durationMs: 83_000, tokens: 123, costUsd: 0.33 });
    expect(nodes[1]!.coordinatorUsage).toEqual({ durationMs: null, tokens: null, costUsd: 0.05 });
    expect(nodes[0]!.implementers).toHaveLength(0);

    const impl = nodes[1]!.implementers[0]!;
    expect(impl.attempts[0]).toMatchObject({ durationMs: 30_000, tokenTotal: 175, costUsd: null });
    expect(impl.attempts[1]).toMatchObject({ durationMs: 72_000, tokenTotal: 1200, costUsd: 0.22 });
    expect(impl.usage).toEqual({ durationMs: 102_000, tokens: 1375, costUsd: 0.22 });
  });

  it('derives panel status by priority: approval > attention > working > ready > empty', () => {
    const eventsWithPendingPerm: LoggedEvent[] = [
      promptEvent(1, 'Run tests'),
      makeEvent(2, 'app', 'permission.request', {
        permissionId: 'perm-1',
        toolCall: { title: 'Run test suite', kind: 'execute', rawInput: { command: 'npm test' } },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      }),
    ];

    // Approval beats warnings and waiting status
    const approvalStatus = derivePanelStatus({
      session: makeSession({ status: 'waiting' }),
      events: eventsWithPendingPerm,
      activity: {
        actors: [],
        timeline: [],
        files: [],
        cost: [],
        coordinatorTurns: [],
        warnings: ['Over-limit warning'],
        subagents: [],
        stages: [],
        plan: null,
      },
    });
    expect(approvalStatus.kind).toBe('approval');
    expect(approvalStatus.dotClass).toBe('bg-warn');
    expect(approvalStatus.subtitle).toBe('Run test suite');
    expect(approvalStatus.detail).toBe('npm test');
    expect(approvalStatus.pendingPermissionId).toBe('perm-1');

    // Attention for disconnected session
    const disconnectedStatus = derivePanelStatus({
      session: makeSession({ status: 'disconnected' }),
      events: [
        promptEvent(1, 'Run tests'),
        makeEvent(2, 'app', 'status', { status: 'disconnected', code: 1 }),
      ],
    });
    expect(disconnectedStatus.kind).toBe('attention');
    expect(disconnectedStatus.dotClass).toBe('bg-err');
    expect(disconnectedStatus.canReconnect).toBe(true);

    // Attention for over-limit round warning even when session is idle
    const overLimitStatus = derivePanelStatus({
      session: makeSession({ status: 'idle' }),
      events: [promptEvent(1, 'Implement feature')],
      activity: {
        actors: [],
        timeline: [],
        files: [],
        cost: [],
        coordinatorTurns: [],
        warnings: [],
        subagents: [],
        stages: [
          makeStage({
            rounds: [
              {
                n: 1,
                backend: 'opencode',
                model: 'gpt-5',
                effort: { requested: 'high', applied: 'high', limit: 'medium', clamped: false },
                overLimit: true,
                score: null,
                status: 'ok',
                costUsd: null,
                tokens: null,
                startedAt: null,
                endedAt: null,
                fallbacks: [],
              },
            ],
          }),
        ],
        plan: null,
      },
    });
    expect(overLimitStatus.kind).toBe('attention');
    expect(overLimitStatus.warnings[0]).toContain('above limit medium');

    // Working prioritizes active running stage
    const runningStage = makeStage({
      status: 'running',
      rounds: [
        {
          n: 1,
          backend: 'deepseek',
          model: 'deepseek-r1',
          effort: { requested: 'high', applied: 'high', limit: 'high', clamped: false },
          overLimit: false,
          score: null,
          status: 'running',
          costUsd: null,
          tokens: null,
          startedAt: null,
          endedAt: null,
          fallbacks: [],
        },
      ],
    });
    const workingStatus = derivePanelStatus({
      session: makeSession({ status: 'running' }),
      events: [promptEvent(1, 'Implement feature')],
      activity: {
        actors: [],
        timeline: [],
        files: [],
        cost: [],
        coordinatorTurns: [],
        warnings: [],
        subagents: [],
        stages: [runningStage],
        plan: null,
      },
    });
    expect(workingStatus.kind).toBe('working');
    expect(workingStatus.dotClass).toBe('bg-accent');
    expect(workingStatus.subtitle).toBe('Add OAuth middleware');
    expect(workingStatus.detail).toBe('DeepSeek (Coder) running');

    // Empty on brand-new session with no prompts
    const emptyStatus = derivePanelStatus({
      session: makeSession({ status: 'idle' }),
      events: [],
    });
    expect(emptyStatus.kind).toBe('empty');
    expect(emptyStatus.dotClass).toBe('bg-dim');
  });

  it('describes confirmed worktree state independently of applied stage files', () => {
    const worktreeSession = makeSession({
      status: 'idle',
      checkout: {
        kind: 'worktree',
        path: '/tmp/wt',
        branch: 'feat/oauth',
        base: 'main',
        repo: '/tmp/repo',
      },
    });
    const activity: Activity = {
      actors: [],
      timeline: [],
      files: [
        {
          path: 'src/oauth.ts',
          added: 10,
          removed: 0,
          status: 'added',
          round: 1,
          actor: 'deepseek',
          actorLabel: 'deepseek',
          stageId: 'st-1',
          applied: true,
        },
      ],
      cost: [],
      coordinatorTurns: [],
      warnings: [],
      subagents: [],
      stages: [makeStage()],
      plan: null,
    };

    const input = {
      session: worktreeSession,
      events: [promptEvent(1, 'Add OAuth')],
      activity,
    };
    const ahead = {
      isWorktree: true,
      exists: true,
      dirty: false,
      unmerged: true,
      dirtyFiles: [],
      unmergedCommits: 2,
      checkoutUnmergedCommits: 2,
    };
    expect(derivePanelStatus(input).mergeReminder).toBeNull();
    expect(derivePanelStatus({ ...input, worktreeStatus: ahead }).mergeReminder).toBe('2 commits to review');
    expect(derivePanelStatus({ ...input, worktreeStatus: { ...ahead, dirty: true } }).mergeReminder)
      .toBe('Commit worktree changes before merging');
    expect(derivePanelStatus({ ...input, worktreeStatus: { ...ahead, checkoutUnmergedCommits: 0 } }).mergeReminder)
      .toBe('Nothing to merge');
    expect(derivePanelStatus({ ...input, worktreeStatus: { ...ahead, checkoutUnmergedCommits: undefined } }).mergeReminder)
      .toBeNull();
    expect(derivePanelStatus({ ...input, worktreeStatus: { ...ahead, exists: false } }).mergeReminder).toBeNull();

    const mergedByResult = derivePanelStatus({
      ...input,
      worktreeStatus: ahead,
      worktreeResult: {
        type: 'worktree.result',
        sessionId: 'sess-1',
        action: 'merge',
        ok: true,
        commit: 'abc1234',
      },
    });
    expect(mergedByResult.mergeReminder).toBeNull();

    const mergedByEvent = derivePanelStatus({
      ...input,
      events: [
        promptEvent(1, 'Add OAuth'),
        makeEvent(2, 'app', 'merge', { commit: 'abc1234' }),
      ],
      worktreeStatus: ahead,
    });
    expect(mergedByEvent.mergeReminder).toBeNull();
  });

  it('shows open planned tasks in the ready banner', () => {
    const activity: Activity = {
      actors: [],
      timeline: [],
      files: [],
      cost: [],
      coordinatorTurns: [],
      warnings: [],
      subagents: [],
      stages: [makeStage({ task: '1' })],
      plan: {
        tasks: [
          { id: '1', title: 'Parser', done: false },
          { id: '2', title: 'UI wiring', done: false },
        ],
        updatedAt: null,
      },
    };
    const input = { session: makeSession(), events: [promptEvent(1, 'Plan two tasks')] };

    const open = derivePanelStatus({ ...input, activity });
    expect(open.kind).toBe('ready');
    expect(open.subtitle).toBe('1 / 2 tasks done');

    const finished = derivePanelStatus({
      ...input,
      activity: {
        ...activity,
        plan: {
          tasks: [
            { id: '1', title: 'Parser', done: false },
            { id: '2', title: 'UI wiring', done: true },
          ],
          updatedAt: null,
        },
      },
    });
    expect(finished.subtitle).toBe('2 / 2 tasks done');
  });

  it('waits for a reply when a prompt has no recorded plan or stages', () => {
    const status = derivePanelStatus({ session: makeSession(), events: [promptEvent(1, 'Consider the options')] });
    expect(status.kind).toBe('ready');
    expect(status.subtitle).toBe('Waiting for your reply');
  });

  it('groups multi-prompt sessions, direct coordinator edits, fallbacks, and over-limit attempts', () => {
    const events: LoggedEvent[] = [
      promptEvent(1, 'Fix token refresh race condition', '2026-11-27T09:56:00.000Z'),
      updateEvent(2, {
        sessionUpdate: 'tool_call',
        toolCallId: 'read-1',
        kind: 'read',
        title: 'Read auth.ts',
        status: 'completed',
        rawInput: { file_path: 'src/auth.ts' },
      }),
      updateEvent(3, {
        sessionUpdate: 'tool_call',
        toolCallId: 'edit-1',
        kind: 'edit',
        title: 'Edit auth.ts',
        status: 'completed',
        rawInput: { file_path: 'src/auth.ts' },
      }),
      promptEvent(4, 'Add OAuth middleware and tests', '2026-11-27T10:05:00.000Z'),
      updateEvent(5, {
        sessionUpdate: 'tool_call',
        toolCallId: 'stage-call-1',
        kind: 'execute',
        title: 'impl run /tmp/task.md',
        status: 'completed',
        rawInput: { command: 'impl run /tmp/task.md' },
        rawOutput: 'stage_id: st-oauth\nstatus: ok\nfallback: claude quota -> deepseek',
      }),
      updateEvent(6, {
        sessionUpdate: 'tool_call',
        toolCallId: 'stage-call-none',
        kind: 'execute',
        title: 'impl run /tmp/skipped.md',
        status: 'failed',
        rawInput: { command: 'impl run /tmp/skipped.md' },
        rawOutput: 'stage_id: none\nstatus: quota\nfallback: opencode out of quota',
      }),
    ];

    const oauthStage = makeStage({
      id: 'st-oauth',
      title: 'Add OAuth middleware',
      rounds: [
        {
          n: 1,
          backend: 'claude',
          model: 'sonnet-4',
          effort: { requested: 'high', applied: 'medium', limit: 'medium', clamped: true },
          overLimit: false,
          score: null,
          status: 'quota',
          costUsd: 0.02,
          tokens: '2k tokens',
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
          tokens: '14k tokens',
          startedAt: null,
          endedAt: null,
          fallbacks: [],
        },
      ],
    });

    const nodes = buildPanelTree({
      session: makeSession({ status: 'idle' }),
      events,
      stagesById: { 'st-oauth': oauthStage },
    });

    expect(nodes).toHaveLength(2);

    const first = nodes[0]!;
    expect(first.isLatest).toBe(false);
    expect(first.coordinator.directFileCount).toBe(1);
    expect(first.coordinator.summary).toContain('Direct edit · 1 file');
    expect(first.collapsedSummary.directEditOnly).toBe(true);
    expect(first.collapsedSummary.fileCount).toBe(1);

    const second = nodes[1]!;
    expect(second.isLatest).toBe(true);
    expect(second.coordinator.summary).toBe('Planned 2 tasks');
    expect(second.implementers).toHaveLength(2);

    const oauthImpl = second.implementers[0]!;
    expect(oauthImpl.stageId).toBe('st-oauth');
    expect(oauthImpl.backend).toBe('deepseek');
    expect(oauthImpl.backendLabel).toBe('DeepSeek · Coder');
    expect(oauthImpl.hasOverLimit).toBe(true);
    expect(oauthImpl.notices).toContain('claude quota -> deepseek');
    expect(oauthImpl.notices).toContain('Ran above configured effort limit');
    expect(oauthImpl.attempts).toHaveLength(2);
    expect(oauthImpl.attempts[0]!.effortText).toBe('high → medium (limit medium)');
    expect(oauthImpl.attempts[1]!.overLimit).toBe(true);

    const skippedImpl = second.implementers[1]!;
    expect(skippedImpl.stageId).toBeNull();
    expect(skippedImpl.status).toBe('warn');
    expect(skippedImpl.statusLabel).toBe('Quota');
    expect(skippedImpl.notices).toContain('OpenCode was out of quota.');
  });

  it('counts only distinct applied paths in a collapsed prompt with held changes', () => {
    const applied = makeStage({ id: 'st-applied' });
    const held = makeStage({ id: 'st-held', status: 'kept', workspaceKept: true });
    const activity: Activity = {
      actors: [], timeline: [], cost: [], coordinatorTurns: [], warnings: [], subagents: [], plan: null,
      stages: [applied, held],
      files: [applied, held].flatMap((stage) => stage.files.map((file) => ({
        ...file, actor: 'deepseek', actorLabel: 'deepseek', stageId: stage.id, applied: stage.id === applied.id,
      }))),
    };
    const [node] = buildPanelTree({ session: makeSession(), events: [promptEvent(1, 'Make changes')], activity });
    expect(node?.collapsedSummary.fileCount).toBe(applied.files.length);
  });

  it('shows a foreign stage as an untrusted failure with its reason', () => {
    const events: LoggedEvent[] = [
      promptEvent(1, 'Port the parser', '2026-11-27T10:05:00.000Z'),
      updateEvent(2, {
        sessionUpdate: 'tool_call',
        toolCallId: 'stage-call-foreign',
        kind: 'execute',
        title: 'impl run /tmp/task.md',
        status: 'failed',
        rawInput: { command: 'impl run /tmp/task.md' },
        rawOutput: 'stage_id: st-foreign\nstatus: foreign\nreason: foreign_model',
      }),
    ];
    const foreignStage = makeStage({
      id: 'st-foreign', status: 'foreign', reason: 'foreign_model', published: false,
      rounds: [{ ...makeStage().rounds[0]!, backend: 'agy', model: 'gemini-pro', actualModels: 'claude-sonnet', status: 'foreign' }],
    });

    const nodes = buildPanelTree({
      session: makeSession({ status: 'idle' }),
      events,
      stagesById: { 'st-foreign': foreignStage },
    });

    const impl = nodes[0]!.implementers[0]!;
    expect(impl.status).toBe('err');
    expect(impl.statusLabel).toBe('Untrusted model');
    expect(impl.notices).toEqual(['Agy ran claude-sonnet instead of gemini-pro, so its work was held aside.']);
  });

  it('shows a kept stage as a warning and a discarded stage as neutral', () => {
    const events: LoggedEvent[] = [
      promptEvent(1, 'Port the parser', '2026-11-27T10:05:00.000Z'),
      updateEvent(2, {
        sessionUpdate: 'tool_call',
        toolCallId: 'stage-call-kept',
        kind: 'execute',
        title: 'impl run /tmp/task.md',
        status: 'failed',
        rawInput: { command: 'impl run /tmp/task.md' },
        rawOutput: 'stage_id: st-kept\nstatus: ok\nreason: workspace_kept',
      }),
    ];
    const build = (stage: ReturnType<typeof makeStage>) =>
      buildPanelTree({ session: makeSession({ status: 'idle' }), events, stagesById: { 'st-kept': stage } })[0]!
        .implementers[0]!;

    const kept = build(makeStage({ id: 'st-kept', status: 'kept', reason: 'workspace_kept' }));
    expect(kept.status).toBe('warn');
    expect(kept.statusLabel).toBe('Kept for review');
    expect(kept.notices).toEqual(['impl kept DeepSeek (deepseek-r1)’s work aside for review.']);

    const discarded = build(makeStage({ id: 'st-kept', status: 'discarded', reason: 'workspace_discarded' }));
    expect(discarded.status).toBe('neutral');
    expect(discarded.statusLabel).toBe('Discarded');
    expect(discarded.notices).toEqual(['impl discarded DeepSeek (deepseek-r1)’s work from the private workspace.']);
    const nodes = buildPanelTree({
      session: makeSession(), events,
      stagesById: { 'st-kept': makeStage({ id: 'st-kept', status: 'discarded', published: false }) },
    });
    expect(nodes[0]!.collapsedSummary.status).toBe('neutral');
  });

  it('sums implementer tokens once per resumed session but keeps duration and cost per attempt', () => {
    const base = makeStage().rounds[0]!;
    const stage = makeStage({
      rounds: [
        { ...base, n: 1, sessionId: 'oc-1', costUsd: 0.1, tokens: 'tokens: in 100, out 20',
          startedAt: '2026-11-27T10:01:00.000Z', endedAt: '2026-11-27T10:01:10.000Z', backend: 'opencode' },
        { ...base, n: 2, sessionId: 'oc-1', costUsd: 0.2, tokens: 'tokens: in 250, out 50',
          startedAt: '2026-11-27T10:01:10.000Z', endedAt: '2026-11-27T10:01:30.000Z', backend: 'opencode' },
      ],
    });
    const nodes = buildPanelTree({
      session: makeSession(),
      events: [promptEvent(1, 'Run the stage', '2026-11-27T10:00:01.000Z')],
      activity: {
        actors: [], timeline: [], files: [], cost: [], coordinatorTurns: [], warnings: [], subagents: [],
        stages: [stage], plan: null,
      },
    });
    expect(nodes[0]!.implementers[0]!.usage).toEqual({ durationMs: 30_000, tokens: 300, costUsd: expect.closeTo(0.3) });
  });

  it('counts a selected reject option as denied, not as an approval', () => {
    const options = [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ];
    const request = (seq: number, permissionId: string, title: string) => makeEvent(seq, 'app', 'permission.request', {
      permissionId, toolCall: { title, kind: 'execute' }, options,
    });
    const nodes = buildPanelTree({
      session: makeSession({ status: 'running' }),
      events: [
        promptEvent(1, 'Do it'),
        request(2, 'perm-deny', 'rm -rf build'),
        makeEvent(3, 'app', 'permission.answered', { permissionId: 'perm-deny', outcome: 'selected', optionId: 'deny' }),
        request(4, 'perm-allow', 'npm test'),
        makeEvent(5, 'app', 'permission.answered', { permissionId: 'perm-allow', outcome: 'selected', optionId: 'allow' }),
      ],
    });
    const approvals = nodes[0]!.coordinator.actions.filter((action) => action.kind === 'approval');
    expect(approvals.map(({ label, status }) => ({ label, status }))).toEqual([
      { label: 'Denied: rm -rf build', status: 'warn' },
      { label: 'Approved: npm test', status: 'ok' },
    ]);
    expect(nodes[0]!.collapsedSummary.approvalCount).toBe(1);
  });
});
