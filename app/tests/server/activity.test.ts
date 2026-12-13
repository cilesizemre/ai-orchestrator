import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildActivity, extractStageReferences } from '../../server/activity/activity.js';
import { cwdSlug } from '../../server/activity/subagents.js';
import { parseStage } from '../../server/impl/stageParser.js';
import { startServer } from '../../server/index.js';
import { EventLog } from '../../server/sessions/eventLog.js';
import { SessionStore } from '../../server/sessions/sessionStore.js';
import type {
  Activity,
  Backend,
  LoggedEvent,
  SessionMeta,
  Settings,
  StageView,
  SubagentRun,
  Subscription,
  Team,
} from '../../shared/types.js';

const ACP_FIXTURES = path.resolve(import.meta.dirname, '../fixtures/acp');
const STAGE_FIXTURES = path.resolve(import.meta.dirname, '../fixtures/stages');
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function loadAcpFixture(fileName: string): Promise<LoggedEvent[]> {
  const raw = await fs.readFile(path.join(ACP_FIXTURES, fileName), 'utf8');
  return raw
    .trim()
    .split('\n')
    .map((line, index) => {
      const parsed = JSON.parse(line) as { t: string; dir: 'in' | 'out'; msg: Record<string, unknown> };
      const msg = parsed.msg;
      const kind =
        typeof msg.method === 'string'
          ? msg.method
          : 'error' in msg
            ? 'rpc.error'
            : 'result' in msg
              ? 'rpc.result'
              : 'rpc.message';
      return {
        seq: index + 1,
        at: parsed.t,
        dir: parsed.dir,
        kind,
        payload: msg,
      };
    });
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn();
    }
  }
});

describe('buildActivity', () => {
  it('replays complete stage references from only the recognized impl terminal', () => {
    const updateEvent = (seq: number, toolCallId: string, update: Record<string, unknown>): LoggedEvent => ({
      seq, dir: 'in', kind: 'session/update', at: `2026-11-26T12:00:0${seq}Z`,
      payload: { params: { update: { sessionUpdate: 'tool_call_update', toolCallId, ...update } } },
    });
    const delta = (terminal_id: string, data: string) => ({ _meta: { terminal_output_delta: { terminal_id, data } } });
    const events = [
      updateEvent(0, 'other', { rawInput: { command: 'cat output.txt' } }),
      updateEvent(1, 'other', delta('other', 'stage_id: st-unrelated\n')),
      updateEvent(2, 'impl', {
        rawInput: { command: '/bin/zsh -lc "impl run prompt.md"' },
        _meta: { terminal_info: { terminal_id: 'run' } },
      }),
      updateEvent(3, 'impl', delta('wrong', 'stage_id: st-wrong-terminal\n')),
      updateEvent(4, 'impl', delta('run', 'log: stage_id: st-prose\n' + 'x'.repeat(8_192))),
      updateEvent(5, 'impl', delta('run', 'stage_id: st-oversized-suffix\nstage_id: st-')),
      updateEvent(6, 'impl', delta('run', 'quota\r\nstatus: quota\nstage_id: st-partial')),
      updateEvent(7, 'impl', { status: 'failed', _meta: { terminal_exit: { terminal_id: 'run', exit_code: 9 } } }),
      updateEvent(8, 'impl', delta('run', '\nstage_id: st-after-exit\n')),
    ];
    expect(extractStageReferences(events.slice(0, 6))).toEqual([]);
    expect(extractStageReferences(events)).toEqual([
      { stageId: 'st-quota', toolCallId: 'impl', fromOutput: true, startedAt: events[2]?.at },
    ]);
  });
  const claudeTeam: Team = {
    coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto' },
    implementers: [
      { backend: 'opencode', maxEffort: 'high' },
      { backend: 'agy', maxEffort: 'high' },
      { backend: 'claude', maxEffort: 'low' },
    ],
  };

  it('computes actor counts, subagent requested vs applied effort, and timeline order from claude-session.jsonl and stage fixtures', async () => {
    const events = await loadAcpFixture('claude-session.jsonl');
    const okStage = await parseStage(path.join(STAGE_FIXTURES, 'ok'));
    const quotaStage = await parseStage(path.join(STAGE_FIXTURES, 'quota-then-ok'));

    const subagents: SubagentRun[] = [
      {
        id: 'fixture-review',
        type: 'ai-orchestrator:implementer',
        model: 'claude-haiku-5-5',
        effort: 'low',
        requestedEffort: 'high',
        startedAt: '2026-11-26T13:13:06.000Z',
      },
    ];

    const activity = buildActivity(events, [okStage, quotaStage], subagents, claudeTeam, null);

    const user = activity.actors.find((actor) => actor.actor === 'user');
    expect(user?.counts).toEqual({ messages: 2, approvals: 0 });
    expect(user?.costUsd).toBeNull();

    const coordinator = activity.actors.find((actor) => actor.actor === 'coordinator');
    expect(coordinator?.counts).toEqual({ turns: 2, toolCalls: 5, stages: 2 });
    expect(coordinator?.costUsd).toBeCloseTo(0.015, 6);

    const stub = activity.actors.find((actor) => actor.actor === ('stub' as Backend));
    expect(stub?.counts).toEqual({ rounds: 1, files: 3 });
    expect(stub?.costUsd).toBeCloseTo(0.04, 6);

    const stub1 = activity.actors.find((actor) => actor.actor === ('stub1' as Backend));
    expect(stub1?.counts).toEqual({ rounds: 1, files: 0 });
    expect(stub1?.costUsd).toBeNull();

    const stub2 = activity.actors.find((actor) => actor.actor === ('stub2' as Backend));
    expect(stub2?.counts).toEqual({ rounds: 1, files: 1 });
    expect(stub2?.costUsd).toBeNull();

    const subActor = activity.actors.find(
      (actor) => typeof actor.actor === 'object' && actor.actor.subagent === 'ai-orchestrator:implementer',
    );
    expect(subActor?.counts).toEqual({ runs: 1 });

    const timestamps = activity.timeline.map((entry) => Date.parse(entry.at));
    for (let i = 1; i < timestamps.length; i += 1) {
      expect(timestamps[i]!).toBeGreaterThanOrEqual(timestamps[i - 1]!);
    }

    const subEntry = activity.timeline.find((entry) => entry.kind === 'subagent');
    expect(subEntry?.detail).toContain('high');
    expect(subEntry?.detail).toContain('low');

    expect(activity.warnings).toEqual([]);
  });

  it('counts user approvals from synthetic Antigravity permission traffic', async () => {
    const events = await loadAcpFixture('agy-session.jsonl');
    const agyTeam: Team = {
      coordinator: { backend: 'agy', model: 'neon', effort: 'high', mode: 'auto' },
      implementers: [{ backend: 'opencode', maxEffort: 'high' }],
    };

    const activity = buildActivity(events, [], [], agyTeam, null);

    const user = activity.actors.find((actor) => actor.actor === 'user');
    expect(user?.counts).toEqual({ messages: 2, approvals: 2 });

    const coordinator = activity.actors.find((actor) => actor.actor === 'coordinator');
    expect(coordinator?.counts).toEqual({ turns: 2, toolCalls: 2, stages: 0 });
    expect(coordinator?.costUsd).toBeNull();
  });

  it('merges stage files with round numbers and direct edit tool calls from coordinator and subagent sessions', async () => {
    const okStage = await parseStage(path.join(STAGE_FIXTURES, 'ok'));
    const quotaStage = await parseStage(path.join(STAGE_FIXTURES, 'quota-then-ok'));

    const events: LoggedEvent[] = [
      {
        seq: 1,
        at: '2026-11-26T14:00:00.000Z',
        dir: 'out',
        kind: 'session/new',
        payload: { jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/tmp/fixture-repo' } },
      },
      {
        seq: 2,
        at: '2026-11-26T14:00:01.000Z',
        dir: 'in',
        kind: 'rpc.result',
        payload: { jsonrpc: '2.0', id: 1, result: { sessionId: 'root-sess' } },
      },
      {
        seq: 3,
        at: '2026-11-26T14:00:02.000Z',
        dir: 'in',
        kind: 'session/update',
        payload: {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'root-sess',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'edit-coord-1',
              title: 'Edit src/direct.ts',
              kind: 'edit',
              status: 'completed',
              locations: [{ path: '/tmp/fixture-repo/src/direct.ts' }],
            },
          },
        },
      },
      {
        seq: 4,
        at: '2026-11-26T14:00:03.000Z',
        dir: 'in',
        kind: 'session/update',
        payload: {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'root-sess',
            update: {
              _meta: { claudeCode: { toolName: 'Agent' } },
              sessionUpdate: 'tool_call',
              toolCallId: 'agent-edit-1',
              name: 'Agent',
              rawInput: { subagent_type: 'ai-orchestrator:implementer', description: 'Fix bug' },
            },
          },
        },
      },
      {
        seq: 5,
        at: '2026-11-26T14:00:04.000Z',
        dir: 'in',
        kind: 'session/update',
        payload: {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'root-sess',
            update: {
              _meta: { claudeCode: { parentToolUseId: 'agent-edit-1' } },
              sessionUpdate: 'tool_call',
              toolCallId: 'edit-sub-1',
              title: 'Edit src/sub.ts',
              kind: 'edit',
              status: 'completed',
              locations: [{ path: '/tmp/fixture-repo/src/sub.ts' }],
            },
          },
        },
      },
    ];

    const activity = buildActivity(events, [okStage, quotaStage], [], claudeTeam, null);

    const greetFile = activity.files.find((f) => f.path === 'src/greet.ts');
    expect(greetFile).toMatchObject({
      path: 'src/greet.ts',
      round: 1,
      actor: 'stub',
      added: 1,
      removed: 0,
    });

    const retryFile = activity.files.find((f) => f.path === 'src/retry.ts');
    expect(retryFile).toMatchObject({
      path: 'src/retry.ts',
      round: 2,
      actor: 'stub2',
    });

    const directFile = activity.files.find((f) => f.path === 'src/direct.ts');
    expect(directFile).toMatchObject({
      path: 'src/direct.ts',
      round: null,
      actor: 'coordinator',
    });

    const subFile = activity.files.find((f) => f.path === 'src/sub.ts');
    expect(subFile).toMatchObject({
      path: 'src/sub.ts',
      round: null,
      actor: { subagent: 'ai-orchestrator:implementer' },
    });
  });

  it('sums cost per backend across stages and coordinator usage updates', () => {
    const events: LoggedEvent[] = [
      {
        seq: 1,
        at: '2026-11-26T14:00:00.000Z',
        dir: 'in',
        kind: 'session/update',
        payload: {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 's1',
            update: {
              sessionUpdate: 'usage_update',
              used: 1000,
              size: 100000,
              cost: { amount: 0.02, currency: 'USD' },
            },
          },
        },
      },
    ];

    const stageA: StageView = {
      id: 'st-a',
      repo: '/tmp/repo',
      title: 'Stage A',
      task: null,
      status: 'ok',
      reason: null,
      skipped: [],
      files: [],
      rounds: [
        {
          n: 1,
          backend: 'opencode',
          model: 'opencode-go/glm-5.3',
          effort: { requested: 'high', applied: 'high', limit: 'high', clamped: false },
          overLimit: false,
          score: 32,
          status: 'ok',
          costUsd: 0.04,
          tokens: null,
          startedAt: '2026-11-26T14:01:00Z',
          endedAt: '2026-11-26T14:01:10Z',
          fallbacks: [],
        },
      ],
    };

    const stageB: StageView = {
      id: 'st-b',
      repo: '/tmp/repo',
      title: 'Stage B',
      task: null,
      status: 'ok',
      reason: null,
      skipped: [],
      files: [],
      rounds: [
        {
          n: 1,
          backend: 'opencode',
          model: 'opencode-go/glm-5.3',
          effort: { requested: 'high', applied: 'high', limit: 'high', clamped: false },
          overLimit: false,
          score: 32,
          status: 'ok',
          costUsd: 0.06,
          tokens: null,
          startedAt: '2026-11-26T14:02:00Z',
          endedAt: '2026-11-26T14:02:10Z',
          fallbacks: [],
        },
        {
          n: 2,
          backend: 'agy',
          model: 'gemini-4-neon',
          effort: { requested: 'high', applied: 'high', limit: 'high', clamped: false },
          overLimit: false,
          score: 50,
          status: 'ok',
          costUsd: null,
          tokens: 'in 12000, out 850',
          startedAt: '2026-11-26T14:03:00Z',
          endedAt: '2026-11-26T14:03:10Z',
          fallbacks: [],
        },
      ],
    };

    const activity = buildActivity(events, [stageA, stageB], [], claudeTeam, null);

    const opencodeCost = activity.cost.find((line) => line.backend === 'opencode');
    expect(opencodeCost?.costUsd).toBeCloseTo(0.1, 6);
    expect(opencodeCost?.rounds).toBe(2);

    const claudeCost = activity.cost.find((line) => line.backend === 'claude');
    expect(claudeCost?.costUsd).toBeCloseTo(0.02, 6);

    const agyCost = activity.cost.find((line) => line.backend === 'agy');
    expect(agyCost?.costUsd).toBeNull();
    expect(agyCost?.tokens).toBe('in 12000, out 850');
  });

  it('derives coordinator turns with duration window, tokens and cost delta', () => {
    const prompt = (seq: number, at: string, text: string): LoggedEvent => ({
      seq,
      at,
      dir: 'out',
      kind: 'session/prompt',
      payload: { jsonrpc: '2.0', method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text }] } },
    });
    const usage = (seq: number, at: string, amount: number): LoggedEvent => ({
      seq,
      at,
      dir: 'in',
      kind: 'session/update',
      payload: {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 's1',
          update: { sessionUpdate: 'usage_update', used: 1, size: 10, cost: { amount, currency: 'USD' } },
        },
      },
    });
    const done = (seq: number, at: string, totalTokens: number): LoggedEvent => ({
      seq,
      at,
      dir: 'in',
      kind: 'rpc.result',
      payload: { jsonrpc: '2.0', id: seq, result: { stopReason: 'end_turn', usage: { totalTokens } } },
    });

    const events: LoggedEvent[] = [
      prompt(1, '2026-11-27T14:00:00.000Z', 'first'),
      usage(2, '2026-11-27T14:00:20.000Z', 0.1),
      done(3, '2026-11-27T14:00:30.000Z', 1000),
      prompt(4, '2026-11-27T14:01:00.000Z', 'second'),
      usage(5, '2026-11-27T14:01:10.000Z', 0.25),
    ];

    const { coordinatorTurns } = buildActivity(events, [], [], claudeTeam, null);

    expect(coordinatorTurns).toHaveLength(2);
    expect(coordinatorTurns[0]).toMatchObject({
      startedAt: '2026-11-27T14:00:00.000Z',
      endedAt: '2026-11-27T14:00:30.000Z',
      tokens: 1000,
    });
    expect(coordinatorTurns[0]?.costUsd).toBeCloseTo(0.1, 6);
    expect(coordinatorTurns[1]).toMatchObject({
      startedAt: '2026-11-27T14:01:00.000Z',
      endedAt: null,
      tokens: null,
    });
    expect(coordinatorTurns[1]?.costUsd).toBeCloseTo(0.15, 6);
  });

  it('closes a coordinator turn on its own rpc.error and ignores results of other requests', () => {
    const prompt = (seq: number, id: number, at: string): LoggedEvent => ({
      seq,
      at,
      dir: 'out',
      kind: 'session/prompt',
      payload: { jsonrpc: '2.0', id, method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: 'p' }] } },
    });
    const events: LoggedEvent[] = [
      prompt(1, 5, '2026-11-27T14:00:00.000Z'),
      {
        seq: 2,
        at: '2026-11-27T14:00:02.000Z',
        dir: 'in',
        kind: 'rpc.error',
        payload: { jsonrpc: '2.0', id: 99, error: { code: -1, message: 'other request' } },
      },
      {
        seq: 3,
        at: '2026-11-27T14:00:04.000Z',
        dir: 'in',
        kind: 'rpc.error',
        payload: { jsonrpc: '2.0', id: 5, error: { code: -32603, message: 'rate limit' } },
      },
      prompt(4, 6, '2026-11-27T14:01:00.000Z'),
      prompt(5, 7, '2026-11-27T14:01:10.000Z'),
      {
        seq: 6,
        at: '2026-11-27T14:01:11.000Z',
        dir: 'in',
        kind: 'rpc.result',
        payload: { jsonrpc: '2.0', id: 6, result: { stopReason: 'cancelled', usage: { totalTokens: 50 } } },
      },
      {
        seq: 7,
        at: '2026-11-27T14:01:20.000Z',
        dir: 'in',
        kind: 'rpc.result',
        payload: { jsonrpc: '2.0', id: 7, result: { stopReason: 'end_turn', usage: { totalTokens: 300 } } },
      },
    ];

    const { coordinatorTurns } = buildActivity(events, [], [], claudeTeam, null);

    expect(coordinatorTurns.map(({ startedAt, endedAt, tokens }) => ({ startedAt, endedAt, tokens }))).toEqual([
      { startedAt: '2026-11-27T14:00:00.000Z', endedAt: '2026-11-27T14:00:04.000Z', tokens: null },
      { startedAt: '2026-11-27T14:01:00.000Z', endedAt: '2026-11-27T14:01:10.000Z', tokens: null },
      { startedAt: '2026-11-27T14:01:10.000Z', endedAt: '2026-11-27T14:01:20.000Z', tokens: 300 },
    ]);
  });

  it('reports null turn cost when the coordinator backend sends no cost', () => {
    const events: LoggedEvent[] = [
      {
        seq: 1,
        at: '2026-11-27T14:00:00.000Z',
        dir: 'out',
        kind: 'session/prompt',
        payload: { jsonrpc: '2.0', method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: 'hi' }] } },
      },
      {
        seq: 2,
        at: '2026-11-27T14:00:05.000Z',
        dir: 'in',
        kind: 'rpc.result',
        payload: { jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn', usage: { totalTokens: 500 } } },
      },
    ];

    const { coordinatorTurns } = buildActivity(events, [], [], claudeTeam, null);

    expect(coordinatorTurns).toEqual([
      {
        startedAt: '2026-11-27T14:00:00.000Z',
        endedAt: '2026-11-27T14:00:05.000Z',
        tokens: 500,
        costUsd: null,
      },
    ]);
  });

  it('produces warnings for over-limit rounds and over-limit implementer subagents only', () => {
    const overLimitStage: StageView = {
      id: 'st-over',
      repo: '/tmp/repo',
      title: 'Over limit stage',
      task: null,
      status: 'ok',
      reason: null,
      skipped: [],
      files: [],
      rounds: [
        {
          n: 1,
          backend: 'opencode',
          model: 'opencode-go/glm-5.3',
          effort: { requested: 'xhigh', applied: 'xhigh', limit: 'high', clamped: false },
          overLimit: true,
          score: 32,
          status: 'ok',
          costUsd: 0.05,
          tokens: null,
          startedAt: '2026-11-26T14:01:00Z',
          endedAt: '2026-11-26T14:01:10Z',
          fallbacks: [],
        },
      ],
    };

    const subagents: SubagentRun[] = [
      {
        id: 'toolu_over',
        type: 'ai-orchestrator:implementer',
        model: 'claude-sonnet-5-5',
        effort: 'high',
        requestedEffort: null,
        startedAt: '2026-11-26T14:02:00Z',
      },
      {
        id: 'toolu_ok',
        type: 'ai-orchestrator:implementer',
        model: 'claude-haiku-5-5',
        effort: 'low',
        requestedEffort: 'high',
        startedAt: '2026-11-26T14:03:00Z',
      },
      {
        id: 'toolu_explore',
        type: 'Explore',
        model: 'claude-opus-5-5',
        effort: 'max',
        requestedEffort: null,
        startedAt: '2026-11-26T14:04:00Z',
      },
    ];

    const activity = buildActivity([], [overLimitStage], subagents, claudeTeam, null);

    expect(activity.warnings).toHaveLength(2);
    expect(activity.warnings[0]).toContain('Over limit stage');
    expect(activity.warnings[0]).toContain('xhigh');
    expect(activity.warnings[1]).toContain('ai-orchestrator:implementer');
    expect(activity.warnings[1]).toContain('high');
  });

  it('attributes named skips and rounds while evaluating each account’s effort cap independently', async () => {
    const stage = await parseStage(path.join(STAGE_FIXTURES, 'ok'));
    const base = stage.rounds[0]!;
    const team: Team = {
      ...claudeTeam,
      implementers: [
        { backend: 'claude', subscriptionId: 'work', maxEffort: 'low' },
        { backend: 'claude', subscriptionId: 'personal', maxEffort: 'medium' },
      ],
    };
    const activity = buildActivity([], [{
      ...stage,
      skipped: [{ backend: 'claude', model: 'sonnet', reason: 'quota', subscriptionId: 'work', accountName: 'Work' }],
      rounds: [
        { ...base, backend: 'claude', subscriptionId: 'work', accountName: 'Work', status: 'quota' },
        { ...base, n: 2, backend: 'claude', subscriptionId: 'personal', accountName: 'Recorded Personal' },
        { ...base, n: 3, backend: 'claude', subscriptionId: 'unknown' },
        { ...base, n: 4, backend: 'claude', subscriptionId: 'personal', effort: { ...base.effort, limit: undefined } },
      ],
    }], [], team, null);

    expect(activity.warnings).toEqual([
      'Stage "Add greeting helper" round 4 (claude@personal) ran at high, above limit medium',
    ]);
    expect(activity.timeline).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'fallback', title: 'Skipped Work (claude@work) sonnet' }),
      expect.objectContaining({ kind: 'round', title: expect.stringContaining('Recorded Personal (claude@personal)') }),
      expect.objectContaining({ kind: 'round', title: expect.stringContaining('claude@unknown') }),
    ]));
  });

  it('serves repeated activity and bounded event pages from a 50,000-event session', async () => {
    const root = await makeTempDir('ai-orch-activity-large-');
    const dataDir = path.join(root, 'data');
    const store = new SessionStore(dataDir);
    const session: SessionMeta = {
      id: 'large-session',
      title: 'Large session',
      repo: root,
      checkout: { kind: 'current', path: root, branch: 'main' },
      team: claudeTeam,
      mode: 'auto',
      acpSessionId: null,
      status: 'idle',
      createdAt: '2026-11-30T00:00:00Z',
      updatedAt: '2026-11-30T00:00:00Z',
      doneAt: null,
    };
    await store.put(session);
    const logPath = store.eventLogPath(session.id);
    const prompt = {
      seq: 1,
      at: session.createdAt,
      dir: 'out',
      kind: 'session/prompt',
      payload: { params: { prompt: [{ type: 'text', text: 'Large session' }] } },
    };
    const chunk = {
      at: session.createdAt,
      dir: 'in',
      kind: 'session/update',
      payload: { params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } } } },
    };
    const rows = Array.from({ length: 50_000 }, (_, index) => JSON.stringify(index === 0 ? prompt : { ...chunk, seq: index + 1 }));
    await fs.writeFile(logPath, rows.join('\n') + '\n');
    const server = await startServer({ dataDir, stateRoot: path.join(root, 'state') });
    cleanups.push(() => server.close());
    const url = 'http://127.0.0.1:' + server.port + '/api/sessions/' + session.id;
    const headers = { Authorization: 'Bearer ' + server.token };
    const read = vi.spyOn(fsSync, 'createReadStream');

    try {
      const first = await fetch(url + '/activity', { headers });
      expect(first.status).toBe(200);
      const activity = await first.json();
      expect(activity.actors[0].counts.messages).toBe(1);
      expect(activity.actors[1].counts.turns).toBe(1);

      read.mockClear();
      const start = performance.now();
      for (let index = 0; index < 3; index += 1) {
        const repeated = await fetch(url + '/activity', { headers });
        expect(await repeated.json()).toEqual(activity);
      }
      expect(performance.now() - start).toBeLessThan(1_000);
      expect(read.mock.calls.filter(([file]) => file === logPath)).toHaveLength(0);

      const tail = await fetch(url + '/events?limit=300', { headers }).then((response) => response.json());
      expect(tail).toMatchObject({ latestSeq: 50_000, hasOlder: true, hasNewer: false });
      expect(tail.events).toHaveLength(300);
      expect(tail.events[0].seq).toBe(49_701);
      expect(tail.events.at(-1).seq).toBe(50_000);
      expect(read.mock.calls.find(([file]) => file === logPath)?.[1]).toMatchObject({ start: expect.any(Number) });
      expect(Number((read.mock.calls.find(([file]) => file === logPath)?.[1] as { start?: number })?.start)).toBeGreaterThan(0);
      const previous = await fetch(url + '/events?limit=500&before=49701', { headers }).then((response) => response.json());
      expect(previous.events[0].seq).toBe(49_201);
      expect(previous.events.at(-1).seq).toBe(49_700);
      const newer = await fetch(url + '/events?limit=10&after=49700', { headers }).then((response) => response.json());
      expect(newer).toMatchObject({ hasOlder: true, hasNewer: true });
      expect(newer.events.map((event: LoggedEvent) => event.seq)).toEqual(Array.from({ length: 10 }, (_, index) => 49_701 + index));
      const complete = await fetch(url + '/events', { headers }).then((response) => response.json());
      expect(complete).toHaveLength(50_000);
      expect(complete[0].seq).toBe(1);
      expect(complete.at(-1).seq).toBe(50_000);
    } finally {
      read.mockRestore();
    }
  });

  it('serves GET /api/sessions/:id/activity from the server', async () => {
    const root = await makeTempDir('ai-orch-activity-http-');
    const dataDir = path.join(root, 'data');
    const stateRoot = path.join(root, 'state');
    const projectsRoot = path.join(root, 'projects');
    const checkout = path.join(root, 'repo');
    await fs.mkdir(checkout, { recursive: true });
    await fs.mkdir(stateRoot, { recursive: true });

    const stageId = 'st-http-1';
    const stageDir = path.join(stateRoot, stageId);
    await fs.cp(path.join(STAGE_FIXTURES, 'ok'), stageDir, { recursive: true });
    await fs.writeFile(path.join(stageDir, 'repo'), checkout);
    const stageSummary = JSON.parse(await fs.readFile(path.join(stageDir, 'summary.json'), 'utf8')) as {
      stage_id: string;
    };
    stageSummary.stage_id = stageId;
    await fs.writeFile(path.join(stageDir, 'summary.json'), JSON.stringify(stageSummary, null, 2), 'utf8');

    const acpSessionId = 'acp-http-1';
    const slug = await cwdSlug(checkout);
    const subagentsDir = path.join(projectsRoot, slug, acpSessionId, 'subagents');
    await fs.mkdir(subagentsDir, { recursive: true });
    await fs.writeFile(
      path.join(subagentsDir, 'agent-a1.meta.json'),
      JSON.stringify({
        agentType: 'ai-orchestrator:implementer',
        toolUseId: 'toolu_http_1',
        model: 'claude-haiku-5-5',
        effort: 'low',
      }),
      'utf8',
    );
    await fs.writeFile(
      path.join(stateRoot, 'agent-limits.log'),
      `2026-11-26T14:53:39Z\t${acpSessionId}\ttoolu_http_1\thigh\tlow\n`,
      'utf8',
    );

    const store = await SessionStore.open(dataDir);
    const sessionMeta: SessionMeta = {
      id: 'sess-http-1',
      title: 'Activity HTTP test',
      repo: checkout,
      checkout: { kind: 'current', path: checkout, branch: 'main' },
      team: claudeTeam,
      mode: 'auto',
      acpSessionId,
      status: 'idle',
      createdAt: '2026-11-26T14:53:00.000Z',
      updatedAt: '2026-11-26T14:54:00.000Z',
      doneAt: null,
    };
    await store.put(sessionMeta);
    await store.put({ ...sessionMeta, id: 'sess-http-other', acpSessionId: 'acp-http-other' });

    const log = new EventLog(store.eventLogPath(sessionMeta.id));
    log.append({
      dir: 'out',
      kind: 'session/prompt',
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: acpSessionId, prompt: [{ type: 'text', text: 'Run stage 1' }] },
      },
    });
    new EventLog(store.eventLogPath('sess-http-other')).append({
      dir: 'in',
      kind: 'session/update',
      payload: { params: { update: {
        sessionUpdate: 'tool_call_update', toolCallId: 'bash-output',
        rawOutput: { stdout: `stage_id: ${stageId}` },
      } } },
    });
    log.append({
      dir: 'in',
      kind: 'session/update',
      payload: {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: acpSessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'bash-stage-1',
            kind: 'execute',
            status: 'completed',
            rawInput: { command: 'impl run prompt.md --pick stub:mid:high' },
            rawOutput: `stage_id: ${stageId}\nstatus: ok\n`,
          },
        },
      },
    });

    const server = await startServer({
      dataDir,
      stateRoot,
      claudeProjectsRoot: projectsRoot,
    });
    cleanups.push(() => server.close());

    const headers = { Authorization: `Bearer ${server.token}` };
    const res = await fetch(`http://127.0.0.1:${server.port}/api/sessions/${sessionMeta.id}/activity`, { headers });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Activity;

    expect(body.actors.find((a) => a.actor === 'user')?.counts.messages).toBe(1);
    expect(body.files.some((f) => f.path === 'src/greet.ts' && f.round === 1)).toBe(true);
    expect(body.subagents).toEqual([
      {
        id: 'toolu_http_1',
        type: 'ai-orchestrator:implementer',
        model: 'claude-haiku-5-5',
        effort: 'low',
        requestedEffort: 'high',
        startedAt: '2026-11-26T14:53:39Z',
      },
    ]);

    const otherRes = await fetch(`http://127.0.0.1:${server.port}/api/sessions/sess-http-other/activity`, { headers });
    expect(otherRes.status).toBe(200);
    expect(((await otherRes.json()) as Activity).stages).toEqual([]);
    const foreignStage = await fetch(`http://127.0.0.1:${server.port}/api/stages/${stageId}?sessionId=sess-http-other`, { headers });
    expect(foreignStage.status).toBe(404);
    const ownedStage = await fetch(`http://127.0.0.1:${server.port}/api/stages/${stageId}?sessionId=${sessionMeta.id}`, { headers });
    expect(ownedStage.status).toBe(200);
    const readLinks = async () => {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/sessions/${sessionMeta.id}/events`, { headers });
      const saved = (await response.json()) as LoggedEvent[];
      return saved.filter((event) => event.kind === 'stage.linked').map((event) => event.payload);
    };
    expect(await Promise.all([readLinks(), readLinks()])).toEqual([
      [{ stageId, toolCallId: 'bash-stage-1' }],
      [{ stageId, toolCallId: 'bash-stage-1' }],
    ]);

    const missing = await fetch(`http://127.0.0.1:${server.port}/api/sessions/no-such-session/activity`, { headers });
    expect(missing.status).toBe(404);
  });

  it('does not read the private config of an unsupported legacy subscription', async () => {
    const root = await makeTempDir('ai-orch-activity-sub-');
    const dataDir = path.join(root, 'data');
    const stateRoot = path.join(root, 'state');
    const home = path.join(root, 'home');
    const checkout = path.join(root, 'repo');
    await fs.mkdir(checkout, { recursive: true });
    await fs.mkdir(stateRoot, { recursive: true });

    const acpSessionId = 'acp-sub-1';
    const subagentsDir = path.join(home, '.claude-legacy', 'projects', await cwdSlug(checkout), acpSessionId, 'subagents');
    await fs.mkdir(subagentsDir, { recursive: true });
    await fs.writeFile(
      path.join(subagentsDir, 'agent-w1.meta.json'),
      JSON.stringify({ agentType: 'Explore', toolUseId: 'fixture-legacy-agent', model: 'claude-sonnet-5-5', effort: 'high' }),
      'utf8',
    );

    const store = await SessionStore.open(dataDir);
    await store.put({
      id: 'sess-sub-1',
      title: 'Legacy session',
      repo: checkout,
      checkout: { kind: 'current', path: checkout, branch: 'main' },
      team: {
        coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto', subscriptionId: 'claude-legacy' },
        implementers: [],
      },
      mode: 'auto',
      acpSessionId,
      status: 'idle',
      createdAt: '2026-11-27T10:00:00.000Z',
      updatedAt: '2026-11-27T10:00:00.000Z',
      doneAt: null,
    });

    const server = await startServer({ dataDir, stateRoot, baseEnv: { ...process.env, HOME: home } });
    cleanups.push(() => server.close());
    const headers = { Authorization: `Bearer ${server.token}`, 'Content-Type': 'application/json' };
    const settingsUrl = `http://127.0.0.1:${server.port}/api/settings`;
    const activityUrl = `http://127.0.0.1:${server.port}/api/sessions/sess-sub-1/activity`;

    const seeded = (await (await fetch(settingsUrl, { headers })).json()) as Settings;
    const legacy: Subscription = {
      id: 'claude-legacy',
      name: 'Legacy account',
      backend: 'claude',
      enabled: true,
      isDefault: false,
      configDir: '~/.claude-legacy',
      preLaunchCommand: null,
      env: {},
      models: null,
      showQuota: true,
    };
    const saveSubscriptions = (subscriptions: Subscription[]) =>
      fetch(settingsUrl, { method: 'PUT', headers, body: JSON.stringify({ subscriptions }) });

    expect((await saveSubscriptions([...seeded.subscriptions, legacy])).status).toBe(400);
    const activity = await fetch(activityUrl, { headers });
    expect(activity.status).toBe(200);
    expect(((await activity.json()) as Activity).subagents).toEqual([]);
  });
});
