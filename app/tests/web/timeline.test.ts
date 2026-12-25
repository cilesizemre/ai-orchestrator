import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ModeOption } from '../../shared/catalog.js';
import type { LoggedEvent } from '../../shared/types.js';
import { codexCoordinator } from '../fixtures/codexCatalog.js';
import { presentStage } from '../../web/chat/stagePresentation.js';
import {
  buildTimeline,
  extractAvailableCommands,
  supportsPromptQueueing,
  type ChatItem,
} from '../../web/chat/timeline.js';

function makeEvent(
  seq: number,
  dir: 'in' | 'out' | 'app',
  kind: string,
  payload: unknown,
  at = `2026-11-26T13:00:${String(seq).padStart(2, '0')}.000Z`,
): LoggedEvent {
  return { seq, at, dir, kind, payload };
}

function updateEvent(seq: number, update: Record<string, unknown>, sessionId = 'sess-1'): LoggedEvent {
  return makeEvent(seq, 'in', 'session/update', {
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update },
  });
}

function promptEvent(seq: number, text: string, id = seq, sessionId = 'sess-1'): LoggedEvent {
  return makeEvent(seq, 'out', 'session/prompt', {
    jsonrpc: '2.0',
    id,
    method: 'session/prompt',
    params: {
      sessionId,
      prompt: [{ type: 'text', text }],
    },
  });
}

function loadFixture(fileName: string): LoggedEvent[] {
  const filePath = path.resolve(import.meta.dirname, '../fixtures/acp', fileName);
  const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n');
  return lines.map((line, index) => {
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

describe('buildTimeline', () => {
  it('preserves a quota result across Codex terminal deltas and a failed exit without rawOutput', () => {
    const items = buildTimeline([
      promptEvent(1, 'Run DeepSeek'),
      updateEvent(2, {
        rawInput: { command: 'impl run prompt.md --pick deepseek' },
        sessionUpdate: 'tool_call', toolCallId: 'exec', status: 'in_progress',
        _meta: { terminal_info: { terminal_id: 'exec' } },
      }),
      updateEvent(3, {
        sessionUpdate: 'tool_call_update', toolCallId: 'exec',
        _meta: { terminal_output_delta: { terminal_id: 'exec', data: 'shell chatter\nstage_id: st-' } },
      }),
      updateEvent(4, {
        sessionUpdate: 'tool_call_update', toolCallId: 'exec',
        _meta: { terminal_output_delta: { terminal_id: 'exec', data: 'deepseek\nstatus: quota\nreason: all_' } },
      }),
      updateEvent(5, {
        sessionUpdate: 'tool_call_update', toolCallId: 'exec',
        _meta: { terminal_output_delta: { terminal_id: 'exec', data: 'quota\n' } },
      }),
      updateEvent(6, {
        sessionUpdate: 'tool_call_update', toolCallId: 'exec', status: 'failed',
        _meta: { terminal_exit: { terminal_id: 'exec', exit_code: 9, signal: null } },
      }),
    ]);
    const stage = items.find((item) => item.kind === 'stage');
    expect(stage).toMatchObject({ stageId: 'st-deepseek', callMeta: {
      output: 'stage_id: st-deepseek\nstatus: quota\nreason: all_quota', status: 'failed', statusLine: 'quota', exitCode: 9,
    } });
    expect(presentStage(undefined, stage?.stageId ?? null, stage?.callMeta).status).toBe('quota');
  });
  it('replays a cancelled prompt by RPC id and stops only tools open in that turn', () => {
    const tool = (seq: number, id: string, status: string) =>
      updateEvent(seq, { sessionUpdate: 'tool_call', toolCallId: id, status, kind: 'execute' });
    const response = (seq: number, id: number) =>
      makeEvent(seq, 'in', 'rpc.result', { id, result: { stopReason: 'cancelled' } });
    const events = [
      promptEvent(1, 'First', 15),
      tool(2, 'complete', 'completed'),
      tool(3, 'open', 'in_progress'),
      response(4, 16),
      response(5, 15),
      promptEvent(6, 'Second', 16),
      tool(7, 'new', 'in_progress'),
      tool(8, 'open', 'completed'),
    ];
    expect(buildTimeline(events.slice(0, 4)).at(-1)).toMatchObject({
      kind: 'tool', call: { id: 'open', status: 'in_progress' },
    });
    for (const log of [events, JSON.parse(JSON.stringify(events)) as LoggedEvent[]]) {
      expect(buildTimeline(log)).toMatchObject([
        { kind: 'user', text: 'First' },
        { kind: 'tool', call: { id: 'complete', status: 'completed' } },
        { kind: 'tool', call: { id: 'open', status: 'stopped', endedAt: events[4]!.at } },
        { kind: 'stopped' },
        { kind: 'user', text: 'Second' },
        { kind: 'tool', call: { id: 'new', status: 'in_progress' } },
      ]);
    }
  });

  it('retains the no-round status and credentials fallback from an earlier tool update', () => {
    const items = buildTimeline([
      promptEvent(1, '# Wire retries'),
      updateEvent(2, {
        sessionUpdate: 'tool_call', toolCallId: 'run', status: 'in_progress',
        rawInput: { command: 'impl run /tmp/retries.md' },
      }),
      updateEvent(3, {
        sessionUpdate: 'tool_call_update', toolCallId: 'run',
        rawOutput: 'stage_id: none\nstatus: not ready\nreason: credentials_missing\nfallback: deepseek pro not ready (exit 4) -> next',
      }),
      updateEvent(4, {
        sessionUpdate: 'tool_call_update', toolCallId: 'run', status: 'failed',
        rawOutput: { stderr: 'exited with code 4', exitCode: 4 },
      }),
    ]);
    expect(items.at(-1)).toMatchObject({
      kind: 'stage', stageId: 'none', callMeta: {
        statusLine: 'not ready', promptHeading: 'Wire retries', exitCode: 4,
        fallbacks: ['fallback: deepseek pro not ready (exit 4) -> next'],
      },
    });
  });

  it('joins chunks of one assistant message into a single item even with metadata updates between them', () => {
    const events: LoggedEvent[] = [
      promptEvent(1, 'Say hello'),
      updateEvent(2, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Hello' },
        messageId: 'msg-1',
      }),
      updateEvent(3, {
        sessionUpdate: 'usage_update',
        used: 100,
        size: 1000,
      }),
      updateEvent(4, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: ', world!' },
        messageId: 'msg-1',
      }),
    ];

    const items = buildTimeline(events);
    expect(items).toEqual([
      { kind: 'user', text: 'Say hello', at: events[0]!.at },
      { kind: 'assistant', text: 'Hello, world!', at: events[1]!.at },
    ]);
  });

  it('folds consecutive thought chunks into one thought item', () => {
    const events: LoggedEvent[] = [
      updateEvent(1, {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'First I should check ' },
      }),
      updateEvent(2, {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'the config file.' },
      }),
      updateEvent(3, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Checking now.' },
      }),
    ];

    const items = buildTimeline(events);
    expect(items).toEqual([
      { kind: 'thought', text: 'First I should check the config file.' },
      { kind: 'assistant', text: 'Checking now.', at: events[2]!.at },
    ]);
  });

  it('groups three completed reads and a completed search into one toolGroup with exact label', () => {
    const events: LoggedEvent[] = [
      updateEvent(1, { sessionUpdate: 'tool_call', toolCallId: 'r1', title: 'Read a.ts', kind: 'read', status: 'pending', rawInput: { file_path: 'a.ts' } }),
      updateEvent(2, { sessionUpdate: 'tool_call_update', toolCallId: 'r1', status: 'completed', rawOutput: 'a' }),
      updateEvent(3, { sessionUpdate: 'tool_call', toolCallId: 'r2', title: 'Read b.ts', kind: 'read', status: 'pending', rawInput: { file_path: 'b.ts' } }),
      updateEvent(4, { sessionUpdate: 'tool_call_update', toolCallId: 'r2', status: 'completed', rawOutput: 'b' }),
      updateEvent(5, { sessionUpdate: 'tool_call', toolCallId: 'r3', title: 'Read c.ts', kind: 'read', status: 'pending', rawInput: { file_path: 'c.ts' } }),
      updateEvent(6, { sessionUpdate: 'tool_call_update', toolCallId: 'r3', status: 'completed', rawOutput: 'c' }),
      updateEvent(7, { sessionUpdate: 'tool_call', toolCallId: 's1', title: 'Find *.ts', kind: 'search', status: 'pending', rawInput: { pattern: '*.ts' } }),
      updateEvent(8, { sessionUpdate: 'tool_call_update', toolCallId: 's1', status: 'completed', rawOutput: 'a.ts' }),
    ];

    const items = buildTimeline(events);
    expect(items).toHaveLength(1);
    const group = items[0];
    expect(group?.kind).toBe('toolGroup');
    if (group?.kind === 'toolGroup') {
      expect(group.label).toBe('Read 3 files · 1 search');
      expect(group.calls.map((c) => c.id)).toEqual(['r1', 'r2', 'r3', 's1']);
      expect(group.calls[0]?.endedAt).toBe(events[1]!.at);
    }
  });

  it('does not group across text or incomplete/failed calls', () => {
    const events: LoggedEvent[] = [
      updateEvent(1, { sessionUpdate: 'tool_call', toolCallId: 'r1', title: 'Read a.ts', kind: 'read', status: 'completed', rawOutput: 'a' }),
      updateEvent(2, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Interleaved' } }),
      updateEvent(3, { sessionUpdate: 'tool_call', toolCallId: 'r2', title: 'Read b.ts', kind: 'read', status: 'failed', rawOutput: 'missing' }),
    ];

    const items = buildTimeline(events);
    expect(items.map((item) => item.kind)).toEqual(['tool', 'assistant', 'tool']);
  });

  it('detects shell-wrapped impl commands without matching quoted command text', () => {
    const commands = [
      `/bin/zsh -lc 'cd "/work with spaces" && IMPL_X=1 "/path with spaces/bin/impl" run "a | b.md" 2>&1 | tail'`,
      'bash -c "env IMPL_X=1 impl resume st-123 feedback.md"',
      'echo "a; impl run prompt.md"',
    ];
    const items = buildTimeline(commands.map((command, index) => updateEvent(index + 1, {
      sessionUpdate: 'tool_call', toolCallId: `shell-${index}`, kind: 'execute', rawInput: { command },
    })));
    expect(items.map((item) => item.kind)).toEqual(['stage', 'stage', 'tool']);
  });

  it('restores background card associations from projected links and honors removed candidates', () => {
    const tool = updateEvent(1, {
      sessionUpdate: 'tool_call', toolCallId: 'bash-run', status: 'completed',
      rawInput: { command: 'impl run stage.md' }, rawOutput: 'Command running in background',
    });
    const link: LoggedEvent = {
      seq: 2, at: tool.at, dir: 'app', kind: 'stage.linked',
      payload: { stageId: 'st-background', toolCallId: 'bash-run' },
    };
    expect(buildTimeline([tool, link])).toMatchObject([{ kind: 'stage', stageId: 'st-background', toolCallId: 'bash-run', callMeta: { status: 'completed' } }]);
    const clear = { ...link, seq: 3, payload: { stageId: 'st-background', toolCallId: null } };
    expect(buildTimeline([tool, link, clear])).toMatchObject([{ kind: 'stage', stageId: null, toolCallId: 'bash-run' }]);
  });

  it('detects impl run and impl resume commands as stage items for both claude and agy shapes', () => {
    const events: LoggedEvent[] = [
      updateEvent(1, {
        _meta: { claudeCode: { toolName: 'Bash' } },
        sessionUpdate: 'tool_call',
        toolCallId: 'bash-claude',
        title: 'Terminal',
        kind: 'execute',
        status: 'pending',
        rawInput: {},
      }),
      updateEvent(2, {
        _meta: { claudeCode: { toolName: 'Bash' } },
        sessionUpdate: 'tool_call_update',
        toolCallId: 'bash-claude',
        title: 'impl run stage.md --pick agy:neon:high',
        rawInput: { command: '  impl run stage.md --pick agy:neon:high' },
      }),
      updateEvent(3, {
        _meta: { claudeCode: { toolName: 'Bash' } },
        sessionUpdate: 'tool_call_update',
        toolCallId: 'bash-claude',
        status: 'completed',
        rawOutput: 'stage_id: 20261126-stage-1\nstatus: ok\n',
      }),
      updateEvent(4, {
        sessionUpdate: 'tool_call',
        toolCallId: 'bash-agy',
        name: 'run_command',
        title: 'impl resume 20261126-stage-1',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { CommandLine: ' impl resume 20261126-stage-1 --pick claude:opus:medium' },
      }),
      updateEvent(5, {
        sessionUpdate: 'tool_call',
        toolCallId: 'bash-other',
        title: 'echo hi',
        kind: 'execute',
        status: 'completed',
        rawInput: { command: 'echo hi' },
        rawOutput: 'hi',
      }),
    ];

    const items = buildTimeline(events);
    expect(items).toMatchObject([
      { kind: 'stage', stageId: '20261126-stage-1', toolCallId: 'bash-claude', callMeta: { status: 'completed', statusLine: 'ok' } },
      { kind: 'stage', stageId: '20261126-stage-1', toolCallId: 'bash-agy', callMeta: { status: 'in_progress' } },
      {
        kind: 'tool',
        call: {
          id: 'bash-other',
          title: 'echo hi',
          kind: 'execute',
          status: 'completed',
          input: { command: 'echo hi' },
          output: 'hi',
          startedAt: events[4]!.at,
          endedAt: events[4]!.at,
        },
      },
    ]);
  });

  it('nests claude Agent tool call updates under one subagent item without using rawInput.effort', () => {
    const events: LoggedEvent[] = [
      updateEvent(1, {
        _meta: { claudeCode: { toolName: 'Agent' } },
        sessionUpdate: 'tool_call',
        toolCallId: 'agent-1',
        name: 'Agent',
        title: 'Task',
        kind: 'think',
        status: 'pending',
        rawInput: {},
      }),
      updateEvent(2, {
        _meta: { claudeCode: { toolName: 'Agent' } },
        sessionUpdate: 'tool_call_update',
        toolCallId: 'agent-1',
        title: 'Implementer OK check (high effort)',
        rawInput: {
          description: 'Implementer OK check',
          subagent_type: 'ai-orchestrator:implementer',
          effort: 'high',
          prompt: 'Reply with OK.',
        },
      }),
      updateEvent(3, {
        _meta: {
          claudeCode: {
            toolName: 'Agent',
            toolResponse: {
              status: 'completed',
              agentType: 'ai-orchestrator:implementer',
              resolvedModel: 'claude-haiku-5-5',
              totalTokens: 23227,
              content: [{ type: 'text', text: 'OK' }],
            },
          },
        },
        sessionUpdate: 'tool_call_update',
        toolCallId: 'agent-1',
      }),
      updateEvent(4, {
        _meta: { claudeCode: { toolName: 'Agent' } },
        sessionUpdate: 'tool_call_update',
        toolCallId: 'agent-1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'OK' } }],
      }),
    ];

    const items = buildTimeline(events);
    expect(items).toHaveLength(1);
    expect(items[0]).toEqual({
      kind: 'subagent',
      id: 'agent-1',
      title: 'Implementer OK check',
      model: 'claude-haiku-5-5',
      effort: null,
      items: [{ kind: 'assistant', text: 'OK', at: events[2]!.at }],
    });
  });

  it('nests ACP subagent_update and child session updates under one subagent item', () => {
    const events: LoggedEvent[] = [
      makeEvent(1, 'in', 'rpc.result', {
        jsonrpc: '2.0',
        id: 2,
        result: { sessionId: 'parent-1' },
      }),
      updateEvent(
        2,
        {
          sessionUpdate: 'subagent_update',
          sessionId: 'child-1',
          title: 'Explore codebase',
        },
        'parent-1',
      ),
      updateEvent(
        3,
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'child-tool-1',
          title: 'Read README.md',
          kind: 'read',
          status: 'completed',
          rawInput: { file_path: 'README.md' },
          rawOutput: '# Repo',
        },
        'child-1',
      ),
      updateEvent(
        4,
        {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Found ' },
        },
        'child-1',
      ),
      updateEvent(
        5,
        {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'README.md.' },
        },
        'child-1',
      ),
    ];

    const items = buildTimeline(events);
    expect(items).toHaveLength(1);
    const sub = items[0];
    expect(sub?.kind).toBe('subagent');
    if (sub?.kind === 'subagent') {
      expect(sub.id).toBe('child-1');
      expect(sub.title).toBe('Explore codebase');
      expect(sub.model).toBeNull();
      expect(sub.effort).toBeNull();
      expect(sub.items.map((item: ChatItem) => item.kind)).toEqual(['tool', 'assistant']);
      expect(sub.items[1]).toEqual({
        kind: 'assistant',
        text: 'Found README.md.',
        at: events[3]!.at,
      });
    }
  });

  it('does not double replayed user_message_chunk from a load', () => {
    const events: LoggedEvent[] = [
      promptEvent(1, 'First question', 10),
      updateEvent(2, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'First answer' },
      }),
      makeEvent(3, 'out', 'session/load', {
        jsonrpc: '2.0',
        id: 20,
        method: 'session/load',
        params: { sessionId: 'sess-1', cwd: '/tmp/repo', mcpServers: [] },
      }),
      updateEvent(4, {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'First question' },
      }),
      updateEvent(5, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'First answer' },
      }),
      makeEvent(6, 'in', 'rpc.result', {
        jsonrpc: '2.0',
        id: 20,
        result: {},
      }),
      updateEvent(7, {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'First question' },
      }),
      promptEvent(8, 'Second question', 21),
    ];

    const items = buildTimeline(events);
    const userItems = items.filter((item) => item.kind === 'user');
    const assistantItems = items.filter((item) => item.kind === 'assistant');
    expect(userItems.map((u) => u.text)).toEqual(['First question', 'Second question']);
    expect(assistantItems.map((a) => a.text)).toEqual(['First answer']);
  });

  it('renders synthetic Claude and Antigravity conversations', () => {
    const claudeEvents = loadFixture('claude-session.jsonl');
    const claudeTimeline = buildTimeline(claudeEvents);
    expect(supportsPromptQueueing(claudeEvents)).toBe(true);
    expect(extractAvailableCommands(claudeEvents).some((c) => c.name === 'ai-impl')).toBe(true);

    const claudeSubagents = claudeTimeline.filter((item) => item.kind === 'subagent');
    expect(claudeSubagents).toHaveLength(1);
    expect(claudeSubagents[0]).toMatchObject({
      kind: 'subagent',
      title: 'Implementer OK check',
      model: 'claude-haiku-5-5',
      effort: null,
    });

    const agyEvents = loadFixture('agy-session.jsonl');
    const agyTimeline = buildTimeline(agyEvents);
    expect(supportsPromptQueueing(agyEvents)).toBe(false);
    expect(extractAvailableCommands(agyEvents).some((c) => c.name === 'plan')).toBe(true);
    expect(agyTimeline.filter((item) => item.kind === 'user')).toHaveLength(2);
    expect(agyTimeline.filter((item) => item.kind === 'assistant')).toHaveLength(2);
    expect(agyTimeline.filter((item) => item.kind === 'tool')).toHaveLength(2);
  });

  it('renders user and agent notices for mode app events and ignores invalid modes', () => {
    const events: LoggedEvent[] = [
      makeEvent(1, 'app', 'mode', { mode: 'default', source: 'user' }),
      makeEvent(2, 'app', 'mode', { mode: 'accept-edits', source: 'agent' }),
      makeEvent(3, 'app', 'mode', { mode: 'bypassPermissions', source: 'user' }),
      makeEvent(4, 'app', 'mode', { source: 'agent' }),
      makeEvent(5, 'app', 'status', { status: 'disconnected' }),
      makeEvent(6, 'app', 'mode', { mode: 'default', source: 'user', deferred: true }),
      makeEvent(7, 'app', 'session.reopened', { reason: 'user' }),
    ];
    const modes: ModeOption[] = [
      { mode: 'default', acpId: 'default', label: 'Manual', description: '' },
      { mode: 'accept-edits', acpId: 'acceptEdits', label: 'Accept edits', description: '' },
    ];

    const items = buildTimeline(events, modes);
    expect(items.filter((item) => item.kind === 'notice' && item.tone === 'info')).toEqual([
      { kind: 'notice', text: 'Mode set to Manual', tone: 'info' },
      { kind: 'notice', text: 'The coordinator switched the mode to Accept edits', tone: 'info' },
      { kind: 'notice', text: 'Mode will be Manual when the session reconnects', tone: 'info' },
    ]);
  });

  it('uses the recorded backend catalog when the same mode has provider-specific labels', () => {
    const events = [makeEvent(1, 'app', 'mode', { mode: 'auto', source: 'agent' })];
    expect(buildTimeline(events, codexCoordinator.modes)).toEqual([
      { kind: 'notice', text: 'The coordinator switched the mode to Auto review', tone: 'info' },
    ]);
    expect(buildTimeline(events)).toEqual([
      { kind: 'notice', text: 'The coordinator switched the mode to auto', tone: 'info' },
    ]);
  });

  it('changes a permission card only from broker events, not from a queued prompt', () => {
    const options = [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }];
    const permissionState = (events: LoggedEvent[]) =>
      buildTimeline(events).flatMap((item) => (item.kind === 'permission' ? [item.state] : []));
    const pending = [
      promptEvent(1, 'Run the tests'),
      makeEvent(2, 'app', 'permission.request', { permissionId: 'perm-1', toolCall: { title: 'npm test' }, options }),
      promptEvent(3, 'Also lint'),
      makeEvent(4, 'in', 'rpc.error', { id: 3, error: { message: 'Queued prompt failed' } }),
    ];
    expect(permissionState(pending)).toEqual(['pending']);
    expect(permissionState([
      ...pending,
      makeEvent(5, 'app', 'permission.answered', { permissionId: 'perm-1', outcome: 'selected', optionId: 'allow' }),
    ])).toEqual(['selected']);
    expect(permissionState([
      ...pending,
      makeEvent(5, 'out', 'session/load', { id: 9, params: { sessionId: 'sess-1' } }),
    ])).toEqual(['expired']);
  });
});

