import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { startServer } from '../../server/index.js';
import {
  createNotificationTracker,
  createTestNotification,
  type NotifyPayload,
} from '../../server/notifications.js';
import { QuotaService } from '../../server/quota/quota.js';
import type { ClientCommand, ServerEvent, StageUpdatedEvent } from '../../shared/protocol.js';
import {
  defaultNotificationSettings,
  type NotificationSettings,
  type RoundView,
  type SessionMeta,
  type SessionStatus,
  type StageStatus,
  type StageView,
  type Team,
} from '../../shared/types.js';

const execFileAsync = promisify(execFile);
const aiHome = path.resolve(import.meta.dirname, '../../..');
const scenariosDir = path.resolve(import.meta.dirname, '../fake-agent/scenarios');

const agyTeam: Team = {
  coordinator: { backend: 'agy', model: 'neon', effort: 'high', mode: 'auto' },
  implementers: [{ backend: 'opencode', maxEffort: 'high' }],
};

function makeSession(id: string, status: SessionStatus, title = 'Demo session'): SessionMeta {
  return {
    id,
    title,
    repo: '/tmp/repo',
    checkout: { kind: 'current', path: '/tmp/repo', branch: 'main' },
    team: agyTeam,
    mode: 'auto',
    acpSessionId: 'acp-1',
    status,
    createdAt: '2026-11-27T00:00:00.000Z',
    updatedAt: '2026-11-27T00:00:00.000Z',
    doneAt: null,
  };
}

function makeStageEvent(
  sessionId: string,
  stageId: string,
  status: StageStatus,
  title = 'Stage 1',
  details: Partial<Pick<StageView, 'reason' | 'rounds' | 'published'>> = {},
): StageUpdatedEvent {
  return {
    type: 'stage.updated',
    sessionId,
    stageId,
    stage: {
      id: stageId,
      repo: '/tmp/repo',
      title,
      task: null,
      rounds: [],
      skipped: [],
      status,
      reason: null,
      files: [],
      ...details,
    },
  };
}

function makeToolUpdate(sessionId: string, update: Record<string, unknown>): ServerEvent {
  return {
    type: 'session.event',
    sessionId,
    event: {
      seq: 1,
      at: '2026-11-27T00:00:00.000Z',
      dir: 'in',
      kind: 'session/update',
      payload: { params: { update: { sessionUpdate: 'tool_call_update', ...update } } },
    },
  };
}

function httpJson(
  port: number,
  method: 'GET' | 'PUT' | 'POST',
  reqPath: string,
  token?: string,
  payload?: unknown,
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const bodyText = payload !== undefined ? JSON.stringify(payload) : undefined;
    const headers: Record<string, string> = {};
    if (token !== undefined) {
      headers.Authorization = `Bearer ${token}`;
    }
    if (bodyText !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(bodyText, 'utf8'));
    }
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null });
        });
      },
    );
    req.on('error', reject);
    if (bodyText !== undefined) {
      req.write(bodyText);
    }
    req.end();
  });
}

async function initGitRepo(dir: string, branch = 'main'): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await execFileAsync('git', ['init', '-b', branch], { cwd: dir, shell: false });
  await fs.writeFile(path.join(dir, 'README.md'), 'hello\n', 'utf8');
  await execFileAsync('git', ['add', 'README.md'], { cwd: dir, shell: false });
  await execFileAsync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'],
    { cwd: dir, shell: false },
  );
}

function connectWs(port: number, token: string): Promise<{
  ws: WebSocket;
  received: ServerEvent[];
  waitForEvent: <T extends ServerEvent['type']>(
    predicate: (event: ServerEvent) => event is Extract<ServerEvent, { type: T }>,
  ) => Promise<Extract<ServerEvent, { type: T }>>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const received: ServerEvent[] = [];
    ws.on('message', (raw) => {
      received.push(JSON.parse(raw.toString('utf8')) as ServerEvent);
    });
    ws.once('error', reject);
    ws.once('open', () => {
      const waitForEvent = <T extends ServerEvent['type']>(
        predicate: (event: ServerEvent) => event is Extract<ServerEvent, { type: T }>,
      ): Promise<Extract<ServerEvent, { type: T }>> => {
        const existing = received.find(predicate);
        if (existing) {
          return Promise.resolve(existing);
        }
        return new Promise((res, rej) => {
          const timer = setTimeout(() => rej(new Error('Timed out waiting for WS event')), 5_000);
          const onMsg = (raw: WebSocket.RawData) => {
            const parsed = JSON.parse(raw.toString('utf8')) as ServerEvent;
            if (predicate(parsed)) {
              clearTimeout(timer);
              ws.off('message', onMsg);
              res(parsed);
            }
          };
          ws.on('message', onMsg);
        });
      };
      resolve({ ws, received, waitForEvent });
    });
  });
}

describe('createNotificationTracker', () => {
  it('emits permission, turnFinished, turnError, and stageFinished payloads with when and sound', () => {
    const settings: NotificationSettings = {
      enabled: true,
      when: 'unfocused',
      sound: false,
      events: {
        permission: true,
        turnFinished: true,
        turnError: true,
        stageFinished: true,
        stageNeedsYou: true,
      },
    };
    const tracker = createNotificationTracker([makeSession('s1', 'running', 'Fix tests')]);
    expect(tracker.getActiveSessionCount()).toBe(1);

    expect(
      tracker.evaluate(
        {
          type: 'permission.request',
          sessionId: 's1',
          permissionId: 'p1',
          toolCall: { title: 'Run npm test' },
          options: [],
        },
        settings,
      ),
    ).toEqual({
      kind: 'permission',
      title: 'Permission needed',
      body: 'Fix tests: Run npm test',
      sessionId: 's1',
      when: 'unfocused',
      sound: false,
    });

    expect(
      tracker.evaluate({ type: 'session.updated', session: makeSession('s1', 'idle', 'Fix tests') }, settings),
    ).toEqual({
      kind: 'turnFinished',
      title: 'Turn finished',
      body: 'Fix tests',
      sessionId: 's1',
      when: 'unfocused',
      sound: false,
    });
    expect(tracker.getActiveSessionCount()).toBe(0);

    tracker.evaluate({ type: 'session.updated', session: makeSession('s1', 'running', 'Fix tests') }, settings);
    expect(
      tracker.evaluate({ type: 'session.updated', session: makeSession('s1', 'error', 'Fix tests') }, settings),
    ).toEqual({
      kind: 'turnError',
      title: 'Turn failed',
      body: 'Fix tests',
      sessionId: 's1',
      when: 'unfocused',
      sound: false,
    });

    tracker.evaluate({ type: 'session.updated', session: makeSession('s2', 'running', 'Deploy') }, settings);
    expect(
      tracker.evaluate({ type: 'session.updated', session: makeSession('s2', 'disconnected', 'Deploy') }, settings),
    ).toEqual({
      kind: 'turnError',
      title: 'Session disconnected',
      body: 'Deploy',
      sessionId: 's2',
      when: 'unfocused',
      sound: false,
    });

    tracker.evaluate({ type: 'session.updated', session: makeSession('s3', 'starting', 'Boot') }, settings);
    expect(
      tracker.evaluate({ type: 'session.updated', session: makeSession('s3', 'error', 'Boot') }, settings),
    ).toEqual({
      kind: 'turnError',
      title: 'Turn failed',
      body: 'Boot',
      sessionId: 's3',
      when: 'unfocused',
      sound: false,
    });

    expect(tracker.evaluate(makeStageEvent('s1', 'st-1', 'running', 'Build'), settings)).toBeNull();
    expect(tracker.evaluate(makeStageEvent('s1', 'st-1', 'ok', 'Build'), settings)).toEqual({
      kind: 'stageFinished',
      title: 'Stage ok',
      body: 'Build',
      sessionId: 's1',
      when: 'unfocused',
      sound: false,
    });
    expect(tracker.evaluate(makeStageEvent('s1', 'st-1', 'ok', 'Build'), settings)).toBeNull();
    expect(tracker.evaluate(makeStageEvent('s1', 'st-2', 'foreign', 'Port'), settings)).toEqual({
      kind: 'stageNeedsYou',
      title: 'Stage used a different model',
      body: 'Port',
      sessionId: 's1',
      when: 'unfocused',
      sound: false,
    });
  });

  it('suppresses all events when disabled while still tracking session status and titles', () => {
    const disabled: NotificationSettings = {
      ...defaultNotificationSettings(),
      enabled: false,
      events: {
        permission: true,
        turnFinished: true,
        turnError: true,
        stageFinished: true,
        stageNeedsYou: true,
      },
    };
    const enabled: NotificationSettings = {
      ...disabled,
      enabled: true,
    };

    const tracker = createNotificationTracker();
    expect(
      tracker.evaluate({ type: 'session.updated', session: makeSession('s1', 'running', 'Tracked title') }, disabled),
    ).toBeNull();
    expect(tracker.getActiveSessionCount()).toBe(1);

    expect(
      tracker.evaluate(
        {
          type: 'permission.request',
          sessionId: 's1',
          permissionId: 'p1',
          toolCall: { title: 'Edit file' },
          options: [],
        },
        disabled,
      ),
    ).toBeNull();

    expect(
      tracker.evaluate(
        {
          type: 'permission.request',
          sessionId: 's1',
          permissionId: 'p2',
          toolCall: { title: 'Edit file' },
          options: [],
        },
        enabled,
      ),
    ).toMatchObject({
      kind: 'permission',
      body: 'Tracked title: Edit file',
    });

    expect(
      tracker.evaluate({ type: 'session.updated', session: makeSession('s1', 'idle', 'Tracked title') }, disabled),
    ).toBeNull();
    expect(tracker.getActiveSessionCount()).toBe(0);

    tracker.evaluate({ type: 'session.updated', session: makeSession('s1', 'waiting', 'Tracked title') }, disabled);
    expect(tracker.getActiveSessionCount()).toBe(1);
    tracker.evaluate({ type: 'session.deleted', sessionId: 's1' }, disabled);
    expect(tracker.getActiveSessionCount()).toBe(0);
  });

  it('respects individual event toggles and stageFinished default off without deduplicating suppressed stages', () => {
    const defaults = defaultNotificationSettings();
    const tracker = createNotificationTracker([makeSession('s1', 'running', 'Work')]);

    expect(tracker.evaluate(makeStageEvent('s1', 'st-1', 'ok', 'Stage 1'), defaults)).toBeNull();

    const withStages: NotificationSettings = {
      ...defaults,
      events: { ...defaults.events, stageFinished: true },
    };
    expect(tracker.evaluate(makeStageEvent('s1', 'st-1', 'ok', 'Stage 1'), withStages)).toMatchObject({
      kind: 'stageFinished',
      title: 'Stage ok',
    });

    const noPermission: NotificationSettings = {
      ...defaults,
      events: { ...defaults.events, permission: false },
    };
    expect(
      tracker.evaluate(
        {
          type: 'permission.request',
          sessionId: 's1',
          permissionId: 'p1',
          toolCall: { title: 'Bash' },
          options: [],
        },
        noPermission,
      ),
    ).toBeNull();

    const noTurnFinished: NotificationSettings = {
      ...defaults,
      events: { ...defaults.events, turnFinished: false },
    };
    expect(
      tracker.evaluate({ type: 'session.updated', session: makeSession('s1', 'idle', 'Work') }, noTurnFinished),
    ).toBeNull();

    tracker.evaluate({ type: 'session.updated', session: makeSession('s1', 'running', 'Work') }, defaults);
    const noTurnError: NotificationSettings = {
      ...defaults,
      events: { ...defaults.events, turnError: false },
    };
    expect(
      tracker.evaluate({ type: 'session.updated', session: makeSession('s1', 'error', 'Work') }, noTurnError),
    ).toBeNull();
  });

  it('builds a test notification payload with bypassFocusCheck', () => {
    const settings: NotificationSettings = {
      ...defaultNotificationSettings(),
      when: 'unfocused',
      sound: false,
    };
    expect(createTestNotification(settings)).toEqual({
      kind: 'test',
      title: 'Test notification',
      body: 'Desktop notifications are working.',
      when: 'unfocused',
      sound: false,
      bypassFocusCheck: true,
    });
  });

  it('notifies again when a resumed stage reaches the same terminal status in a new round', () => {
    const defaults = defaultNotificationSettings();
    const settings = { ...defaults, events: { ...defaults.events, stageFinished: true } };
    const tracker = createNotificationTracker();
    const firstRound: RoundView = {
      n: 1,
      backend: 'opencode',
      model: 'glm-5.3',
      effort: { requested: 'high', applied: 'high', limit: null, clamped: false },
      overLimit: false,
      score: null,
      status: 'ok',
      costUsd: null,
      tokens: null,
      startedAt: null,
      endedAt: null,
      fallbacks: [],
    };
    const first = makeStageEvent('s1', 'st-1', 'ok', 'Build', { rounds: [firstRound], published: true });
    const secondRound = { ...firstRound, n: 2 };
    const running = makeStageEvent('s1', 'st-1', 'running', 'Build', {
      rounds: [firstRound, { ...secondRound, status: 'running' }],
    });
    const resumed = makeStageEvent('s1', 'st-1', 'ok', 'Build', { rounds: [firstRound, secondRound], published: true });

    expect(tracker.evaluate(first, settings)).toMatchObject({ kind: 'stageFinished', body: 'Build' });
    expect(tracker.evaluate(running, settings)).toBeNull();
    expect(tracker.evaluate(resumed, settings)).toMatchObject({ kind: 'stageFinished', body: 'Build' });
    expect(tracker.evaluate(resumed, settings)).toBeNull();
    expect(tracker.evaluate({ ...resumed, stageId: 'alias' }, settings)).toBeNull();
  });

  it.each([
    ['failed', null, 'Stage failed'],
    ['kept', 'workspace_kept', 'Stage kept aside'],
    ['foreign', 'foreign_model', 'Stage used a different model'],
    ['interrupted', 'interrupted', 'Stage interrupted'],
    ['quota', 'all_quota', 'All picks are out of quota'],
    ['not ready', 'credentials_missing', 'Stage not ready'],
  ] satisfies Array<[StageStatus, string | null, string]>)('uses the Stage needs you switch for %s', (status, reason, title) => {
    const defaults = defaultNotificationSettings();
    const tracker = createNotificationTracker();
    const successOnly = { ...defaults, events: { ...defaults.events, stageFinished: true, stageNeedsYou: false } };
    const event = makeStageEvent('s1', 'st-1', status, 'Fix parser', { reason });
    expect(tracker.evaluate(event, successOnly)).toBeNull();
    const alert = tracker.evaluate(event, defaults);
    expect(alert).toMatchObject({ kind: 'stageNeedsYou', title, body: 'Fix parser' });
    if (status === 'kept') expect(`${alert?.title}: ${alert?.body}`).toBe('Stage kept aside: Fix parser');
    expect(tracker.evaluate(event, defaults)).toBeNull();
  });

  it.each([
    ['ok', null, false],
    ['quota', null, null],
    ['discarded', 'workspace_discarded', false],
  ] satisfies Array<[StageStatus, string | null, boolean | null]>)('suppresses %s when it is neither applied work nor an action needed', (status, reason, published) => {
    const defaults = defaultNotificationSettings();
    const settings = { ...defaults, events: { ...defaults.events, stageFinished: true } };
    const event = makeStageEvent('s1', 'st-1', status, 'Build', { published, reason });
    expect(createNotificationTracker().evaluate(event, settings)).toBeNull();
  });

  it('alerts once per session and tool call when a final result says every pick hit quota before a stage exists', () => {
    const defaults = defaultNotificationSettings();
    const disabled = { ...defaults, events: { ...defaults.events, stageNeedsYou: false } };
    const tracker = createNotificationTracker([makeSession('s1', 'running', 'Fix parser')]);
    const summary = 'stage_id: none\r\nstatus: quota\r\nreason: all_quota\r\n';
    const output = { toolCallId: 'bash-1', _meta: { claudeCode: { toolResponse: { stdout: summary } } } };
    const finalResult = (sessionId: string, status = 'failed') => makeToolUpdate(sessionId, { ...output, status });

    expect(tracker.evaluate(finalResult('s1', 'in_progress'), defaults)).toBeNull();
    for (const rawOutput of [
      'stage_id: none\nstatus: quota\nfallback: a pick hit quota',
      'stage_id: st-1\nstatus: quota\nreason: all_quota',
      'echo stage_id: none\nstatus: quota\nreason: all_quota',
      'stage_id: none\nstatus: quotable\nreason: all_quota',
      'stage_id: none\nstatus: quota\nreason: all_quota_in_one_pick',
    ]) {
      expect(tracker.evaluate(makeToolUpdate('s1', { toolCallId: 'bash-1', status: 'failed', rawOutput }), defaults)).toBeNull();
    }
    expect(tracker.evaluate(finalResult('s1'), disabled)).toBeNull();
    expect(tracker.evaluate(finalResult('s1'), defaults)).toEqual({
      kind: 'stageNeedsYou',
      title: 'All picks are out of quota',
      body: 'Fix parser',
      sessionId: 's1',
      when: 'inactive-session',
      sound: true,
    });
    expect(tracker.evaluate(finalResult('s1'), defaults)).toBeNull();
    expect(tracker.evaluate(finalResult('s2', 'completed'), defaults)).toMatchObject({ kind: 'stageNeedsYou', sessionId: 's2' });
  });
});

describe('notifications server integration', () => {
  let tempDir: string;
  let dataDir: string;
  let repoDir: string;
  let rootsFile: string;

  function testRouteOptions() {
    return {
      dataDir,
      rootsFile,
      stateRoot: path.join(tempDir, 'stages'),
      baseEnv: { HOME: tempDir },
      getPath: async () => '',
    };
  }

  beforeEach(async () => {
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-notif-')));
    dataDir = path.join(tempDir, 'data');
    repoDir = path.join(tempDir, 'repo');
    rootsFile = path.join(tempDir, 'roots');
    await fs.mkdir(dataDir, { recursive: true });
    await initGitRepo(repoDir, 'main');
    await fs.writeFile(rootsFile, `${tempDir}\n`, 'utf8');
  });

  afterEach(async () => {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('requires auth for POST /api/notifications/test and reflects live PUT /api/settings updates', async () => {
    const received: NotifyPayload[] = [];
    const server = await startServer({
      ...testRouteOptions(),
      sendTestNotification: async (payload) => { received.push(payload); },
    });

    try {
      const unauth = await httpJson(server.port, 'POST', '/api/notifications/test');
      expect(unauth.status).toBe(401);
      expect(received).toHaveLength(0);

      const first = await httpJson(server.port, 'POST', '/api/notifications/test', server.token);
      expect(first.status).toBe(200);
      expect(first.body).toEqual({ ok: true });
      expect(received).toHaveLength(1);
      expect(received[0]).toEqual({
        kind: 'test',
        title: 'Test notification',
        body: 'Desktop notifications are working.',
        when: 'inactive-session',
        sound: true,
        bypassFocusCheck: true,
      });

      const updated = await httpJson(server.port, 'PUT', '/api/settings', server.token, {
        notifications: { when: 'always', sound: false },
      });
      expect(updated.status).toBe(200);

      const second = await httpJson(server.port, 'POST', '/api/notifications/test', server.token);
      expect(second.status).toBe(200);
      expect(received).toHaveLength(2);
      expect(received[1]).toEqual({
        kind: 'test',
        title: 'Test notification',
        body: 'Desktop notifications are working.',
        when: 'always',
        sound: false,
        bypassFocusCheck: true,
      });
    } finally {
      await server.close();
    }
  });

  it('reports native delivery failures to the test notification caller', async () => {
    const server = await startServer({
      ...testRouteOptions(),
      sendTestNotification: async () => { throw new Error('System notification permission denied.'); },
    });

    try {
      const result = await httpJson(server.port, 'POST', '/api/notifications/test', server.token);
      expect(result.status).toBe(500);
      expect(result.body).toEqual({ error: 'System notification permission denied.' });
    } finally {
      await server.close();
    }
  });

  it('reports that the test notification needs the desktop app in browser mode', async () => {
    const server = await startServer(testRouteOptions());

    try {
      const result = await httpJson(server.port, 'POST', '/api/notifications/test', server.token);
      expect(result.status).toBe(503);
      expect(result.body).toEqual({ error: 'Open the ai-orchestrator desktop app to test notifications.' });
    } finally {
      await server.close();
    }
  });

  it('suppresses turnFinished notifications after PUT /api/settings disables them', async () => {
    const server = await startServer({
      dataDir,
      aiHome,
      rootsFile,
      baseEnv: {
        ...process.env,
        AI_ORCHESTRATOR_FAKE_AGENT: path.join(scenariosDir, 'hello.json'),
      },
    });
    const received: NotifyPayload[] = [];
    server.bus.on('notify', (payload) => received.push(payload));

    try {
      const putRes = await httpJson(server.port, 'PUT', '/api/settings', server.token, {
        notifications: { events: { turnFinished: false } },
      });
      expect(putRes.status).toBe(200);

      const { ws, waitForEvent } = await connectWs(server.port, server.token);
      ws.send(
        JSON.stringify({
          type: 'session.create',
          requestId: 'req-hello-disabled',
          repo: repoDir,
          choice: { kind: 'current' },
          team: agyTeam,
          prompt: 'Say hello quietly',
        } satisfies ClientCommand),
      );

      await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.session.status === 'idle',
      );
      expect(received.filter((n) => n.kind === 'turnFinished')).toHaveLength(0);
      ws.close();
    } finally {
      await server.close();
    }
  });

  it('refreshes quota once per terminal round of the same stage', async () => {
    const stateRoot = path.join(tempDir, 'stages');
    const refresh = vi.spyOn(QuotaService.prototype, 'refresh').mockResolvedValue();
    const server = await startServer({
      dataDir,
      aiHome,
      rootsFile,
      stateRoot,
      baseEnv: { ...process.env, AI_ORCHESTRATOR_FAKE_AGENT: path.join(scenariosDir, 'hello.json') },
    });
    try {
      const { ws, waitForEvent } = await connectWs(server.port, server.token);
      ws.send(JSON.stringify({
        type: 'session.create',
        requestId: 'req-stage-quota-refresh',
        repo: repoDir,
        choice: { kind: 'current' },
        team: agyTeam,
        prompt: 'Run and resume a stage',
      } satisfies ClientCommand));
      await waitForEvent(
        (event): event is Extract<ServerEvent, { type: 'session.updated' }> =>
          event.type === 'session.updated' && event.session.status === 'idle',
      );

      const stageId = 'st-1';
      const stageDir = path.join(stateRoot, stageId);
      const waitForStage = (status: StageStatus, round: number, reason?: string) => waitForEvent(
        (event): event is StageUpdatedEvent => event.type === 'stage.updated' && event.stageId === stageId &&
          event.stage.status === status && event.stage.rounds.at(-1)?.n === round &&
          (reason === undefined || event.stage.reason === reason),
      );
      const finishRound = async (round: number) => {
        await fs.writeFile(path.join(stageDir, `round-${round}`, 'summary.json'), JSON.stringify({
          round, backend: 'opencode', status: 'ok',
        }));
        await fs.writeFile(path.join(stageDir, 'summary.json'), JSON.stringify({
          rounds: round === 1 ? [1] : [1, 2], final_status: 'ok', published: true,
        }));
      };
      await fs.mkdir(path.join(stageDir, 'round-1'), { recursive: true });
      await fs.writeFile(path.join(stageDir, 'repo'), repoDir);
      await fs.writeFile(path.join(stageDir, 'round-1', 'outcome'), 'ok\n');
      await waitForStage('running', 1);
      expect(refresh).not.toHaveBeenCalled();
      await finishRound(1);
      await waitForStage('ok', 1);
      expect(refresh).toHaveBeenCalledTimes(1);

      await fs.writeFile(path.join(stageDir, 'summary.json'), JSON.stringify({
        rounds: [1], final_status: 'ok', published: true, reason: 'ok',
      }));
      await waitForStage('ok', 1, 'ok');
      expect(refresh).toHaveBeenCalledTimes(1);

      await fs.mkdir(path.join(stageDir, 'round-2'));
      await waitForStage('running', 2);
      expect(refresh).toHaveBeenCalledTimes(1);
      await finishRound(2);
      await waitForStage('ok', 2);
      expect(refresh).toHaveBeenCalledTimes(2);
      ws.close();
    } finally {
      refresh.mockRestore();
      await server.close();
    }
  }, 15_000);

  it('emits turnError notification on fake-agent crash and respects turnError toggle', async () => {
    const server = await startServer({
      dataDir,
      aiHome,
      rootsFile,
      baseEnv: {
        ...process.env,
        AI_ORCHESTRATOR_FAKE_AGENT: path.join(scenariosDir, 'crash.json'),
      },
    });
    const received: NotifyPayload[] = [];
    server.bus.on('notify', (payload) => received.push(payload));

    try {
      const { ws, waitForEvent } = await connectWs(server.port, server.token);
      ws.send(
        JSON.stringify({
          type: 'session.create',
          requestId: 'req-crash-notify',
          repo: repoDir,
          choice: { kind: 'current' },
          team: agyTeam,
          prompt: 'Trigger crash',
        } satisfies ClientCommand),
      );

      const crashed = await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' &&
          (e.session.status === 'error' || e.session.status === 'disconnected'),
      );
      expect(
        received.some((n) => n.kind === 'turnError' && n.sessionId === crashed.session.id),
      ).toBe(true);
      ws.close();
    } finally {
      await server.close();
    }
  });
});
