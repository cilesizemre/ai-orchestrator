import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { StageUpdatedEvent } from '../../shared/protocol.js';
import type { StageView, Team } from '../../shared/types.js';
import { startServer } from '../../server/index.js';
import { StageWatcher } from '../../server/impl/stageWatcher.js';
import { createNotificationTracker } from '../../server/notifications.js';
import { defaultNotificationSettings } from '../../shared/types.js';

const FIXTURES = path.resolve(import.meta.dirname, '../fixtures/stages');
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for condition');
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn();
    }
  }
});

describe('StageWatcher', () => {
  it('discovers a background stage created after its tool call completed', async () => {
    const stateRoot = await makeTempDir('ai-orch-state-');
    const repo = await makeTempDir('ai-orch-repo-');
    const events: StageUpdatedEvent[] = [];
    const watcher = new StageWatcher({ stateRoot, pollIntervalMs: 25, onUpdate: (event) => events.push(event) });
    cleanups.push(() => watcher.close());

    watcher.startSession('session-background', repo, null);
    watcher.observeToolUpdate('session-background', 'bash-run', { rawInput: { command: 'impl run prompt.md' } });
    watcher.observeToolUpdate('session-background', 'bash-run', { status: 'completed', rawOutput: 'Command running in background' });
    const stageDir = path.join(stateRoot, 'st-background');
    await fs.mkdir(path.join(stageDir, 'round-1'), { recursive: true });
    await fs.writeFile(path.join(stageDir, 'repo'), repo);

    await waitFor(() => events.some((event) => event.stageId === 'st-background'), 600);
    expect(watcher.getStageLinksForSession('session-background')).toEqual([{ stageId: 'st-background', toolCallId: 'bash-run' }]);
    expect(events[0]?.toolCallId).toBe('bash-run');
  });

  it('links by stage_id in tool output and emits final update on complete', async () => {
    const stateRoot = await makeTempDir('ai-orch-state-');
    const stageId = 'st-linked-by-id';
    const stageDir = path.join(stateRoot, stageId);
    await fs.cp(path.join(FIXTURES, 'ok'), stageDir, { recursive: true });
    const stageJson = JSON.parse(await fs.readFile(path.join(stageDir, 'summary.json'), 'utf8')) as {
      stage_id: string;
    };
    stageJson.stage_id = stageId;
    await fs.writeFile(path.join(stageDir, 'summary.json'), JSON.stringify(stageJson, null, 2), 'utf8');

    const events: StageUpdatedEvent[] = [];
    const watcher = new StageWatcher({
      stateRoot,
      pollIntervalMs: 50,
      onUpdate: (event) => events.push(event),
    });
    cleanups.push(() => watcher.close());

    watcher.startSession('sess-1', '/tmp/fixture-repo', null, 0);
    watcher.observeToolUpdate('sess-1', 'tc-1', {
      rawInput: { command: 'impl run prompt.md' },
      rawOutput: `stage_id: ${stageId}\nstatus: ok\n`,
      status: 'completed',
    });

    await waitFor(() => events.length > 0);
    expect(events[0]?.sessionId).toBe('sess-1');
    expect(events[0]?.stageId).toBe(stageId);
    expect(events[0]?.toolCallId).toBe('tc-1');
    expect((events[0]?.stage as StageView).status).toBe('ok');

    watcher.stopSession('sess-1');
    const countAfterComplete = events.length;

    await fs.writeFile(path.join(stageDir, 'round-1', 'prompt.md'), '# Changed after stop\n', 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(events.length).toBe(countAfterComplete);
  });

  it('assigns a failed Codex impl terminal to its real quota stage on a shared checkout', async () => {
    const stateRoot = await makeTempDir('ai-orch-state-');
    const repo = await makeTempDir('ai-orch-repo-');
    const stageId = 'st-deepseek-quota';
    const stageDir = path.join(stateRoot, stageId);
    await fs.cp(path.join(FIXTURES, 'ok'), stageDir, { recursive: true });
    await fs.writeFile(path.join(stageDir, 'repo'), `${repo}\n`);
    await fs.writeFile(path.join(stageDir, 'summary.json'), JSON.stringify({
      stage_id: stageId, repo, rounds: [1], final_status: 'quota', reason: 'all_quota', exit_code: 9,
    }));

    const events: StageUpdatedEvent[] = [];
    const watcher = new StageWatcher({ stateRoot, pollIntervalMs: 25, onUpdate: (event) => events.push(event) });
    cleanups.push(() => watcher.close());
    const startedAt = Date.now() - 1_000;
    watcher.startSession('unrelated', repo, null, startedAt);
    watcher.startSession('codex', repo, null, startedAt);
    watcher.observeToolUpdate('unrelated', 'other-run', {
      rawInput: { command: 'cat output.txt' },
      _meta: { terminal_output_delta: { terminal_id: 'other', data: `stage_id: ${stageId}\n` } },
    });
    watcher.observeToolUpdate('codex', 'exec-run', {
      rawInput: { command: 'impl run prompt.md --pick deepseek' },
      _meta: { terminal_info: { terminal_id: 'exec-terminal' } },
    });
    for (const data of ['stage_i', `d: ${stageId}\r\nstatus: quota\nreason: all_quota\n`]) {
      watcher.observeToolUpdate('codex', 'exec-run', {
        _meta: { terminal_output_delta: { terminal_id: 'exec-terminal', data } },
      });
    }
    watcher.observeToolUpdate('codex', 'exec-run', {
      status: 'failed', _meta: { terminal_exit: { terminal_id: 'exec-terminal', exit_code: 9 } },
    });

    await waitFor(() => events.length > 0);
    expect(events[0]).toMatchObject({
      sessionId: 'codex', toolCallId: 'exec-run', stageId,
      stage: { status: 'quota', reason: 'all_quota', exitCode: 9 },
    });
    expect(watcher.getStageLinksForSession('unrelated')).toEqual([]);
  });

  it('links a running stage by repo realpath created after the call started and tracks updates until complete', async () => {
    const stateRoot = await makeTempDir('ai-orch-state-');
    const repoBase = await makeTempDir('ai-orch-repo-');
    const realRepo = await fs.realpath(repoBase);
    const symlinkDir = await makeTempDir('ai-orch-link-');
    const repoLink = path.join(symlinkDir, 'repo-symlink');
    await fs.symlink(realRepo, repoLink);

    const oldStage = path.join(stateRoot, 'st-old');
    await fs.mkdir(path.join(oldStage, 'round-1'), { recursive: true });
    await fs.writeFile(path.join(oldStage, 'repo'), `${realRepo}\n`, 'utf8');
    const past = new Date(Date.now() - 10_000);
    await fs.utimes(oldStage, past, past);

    const events: StageUpdatedEvent[] = [];
    const team: Team = {
      coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto' },
      implementers: [{ backend: 'opencode', maxEffort: 'medium' }],
    };
    const watcher = new StageWatcher({
      stateRoot,
      pollIntervalMs: 50,
      onUpdate: (event) => events.push(event),
    });
    cleanups.push(() => watcher.close());

    watcher.startSession('sess-2', repoLink, team);
    watcher.observeToolUpdate('sess-2', 'tc-2', { rawInput: { command: 'impl run prompt.md' } });

    await new Promise((resolve) => setTimeout(resolve, 30));

    const liveStage = path.join(stateRoot, 'st-live-1');
    await fs.mkdir(path.join(liveStage, 'round-1'), { recursive: true });
    await fs.writeFile(path.join(liveStage, 'repo'), `${realRepo}\n`, 'utf8');
    await fs.writeFile(path.join(liveStage, 'round-1', 'prompt.md'), '# Live watch\n', 'utf8');
    await fs.writeFile(path.join(liveStage, 'round-1', 'backend'), 'opencode\n', 'utf8');
    await fs.writeFile(path.join(liveStage, 'round-1', 'model'), 'opencode-go/glm-5.3\n', 'utf8');
    await fs.writeFile(path.join(liveStage, 'round-1', 'effort'), 'high\n', 'utf8');

    await waitFor(() => events.some((e) => e.stageId === 'st-live-1' && (e.stage as StageView).status === 'running'));
    expect(events.some((e) => e.stageId === 'st-old')).toBe(false);

    await fs.writeFile(path.join(liveStage, 'round-1', 'outcome'), 'ok\n', 'utf8');
    await fs.writeFile(
      path.join(liveStage, 'round-1', 'summary.json'),
      JSON.stringify({
        schema: 1,
        stage_id: 'st-live-1',
        round: 1,
        backend: 'opencode',
        model: { requested: 'mid', resolved: 'opencode-go/glm-5.3' },
        effort: { requested: 'high', applied: 'high', limit: null, clamped: false, note: '' },
        score: 32,
        status: 'ok',
        child_exit: 0,
        models: 'opencode-go/glm-5.3',
        session: 'ses-1',
        resumed_session: null,
        cost: { est_go_usage_usd: 0.02 },
        notes: [],
        fallbacks: [],
        started_at: '2026-11-26T14:00:00Z',
        ended_at: '2026-11-26T14:00:10Z',
      }),
      'utf8',
    );
    await fs.writeFile(
      path.join(liveStage, 'summary.json'),
      JSON.stringify({
        schema: 1,
        stage_id: 'st-live-1',
        repo: realRepo,
        rounds: [1],
        sessions: [],
        skipped: [],
        final_status: 'ok',
        exit_code: 0,
        updated_at: '2026-11-26T14:00:10Z',
      }),
      'utf8',
    );

    watcher.observeToolUpdate('sess-2', 'tc-2', { status: 'completed' });
    await waitFor(() => events.at(-1)?.stage.status === 'ok');
    const last = events[events.length - 1];
    expect(last?.stageId).toBe('st-live-1');
    const stageView = last?.stage as StageView;
    expect(stageView.status).toBe('ok');
    expect(stageView.rounds[0]?.overLimit).toBe(true);
  });

  it('does not watch or emit when tool output reports stage_id: none', async () => {
    const stateRoot = await makeTempDir('ai-orch-state-');
    const events: StageUpdatedEvent[] = [];
    const watcher = new StageWatcher({
      stateRoot,
      pollIntervalMs: 40,
      onUpdate: (event) => events.push(event),
    });
    cleanups.push(() => watcher.close());

    watcher.startSession('sess-3', '/tmp/fixture-repo', null);
    watcher.observeToolUpdate('sess-3', 'tc-3', {
      rawInput: { command: 'impl run prompt.md' },
      rawOutput: 'stage_id: none\nstatus: quota\nfallback: agy precheck quota -> next\n',
      status: 'completed',
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(events).toEqual([]);
  });

  it('requires explicit output for shared realpaths and keeps watching after the owning session closes', async () => {
    const stateRoot = await makeTempDir('ai-orch-state-');
    const repo = await makeTempDir('ai-orch-repo-');
    const otherRepo = await makeTempDir('ai-orch-repo-');
    const repoLink = path.join(otherRepo, 'repo-link');
    await fs.symlink(repo, repoLink);
    const events: StageUpdatedEvent[] = [];
    const watcher = new StageWatcher({ stateRoot, pollIntervalMs: 25, onUpdate: (event) => events.push(event) });
    cleanups.push(() => watcher.close());
    watcher.startSession('a', repo, null);
    watcher.startSession('b', repoLink, null);
    watcher.startSession('other', otherRepo, null);
    watcher.observeToolUpdate('b', 'run-b', { rawInput: { command: '/bin/zsh -lc "cd /tmp && impl run prompt.md"' } });
    watcher.observeToolUpdate('b', 'run-b', { status: 'completed', rawOutput: 'Command running in background' });

    const id = 'shared-checkout';
    const stageDir = path.join(stateRoot, id);
    await fs.mkdir(path.join(stageDir, 'round-1'), { recursive: true });
    await fs.writeFile(path.join(stageDir, 'repo'), repo);
    watcher.observeToolUpdate('other', 'task-output', { rawOutput: { stderr: `stage_id: ${id}\n` } });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(watcher.getSessionId(id)).toBeNull();
    expect(events).toEqual([]);

    watcher.observeToolUpdate('b', 'bash-output', {
      rawOutput: { output: 'Background output', stdout: 'still there' },
      _meta: { claudeCode: { toolResponse: { stderr: `stage_id: ${id}\n` } } },
    });
    await waitFor(() => events.some((event) => event.stage.status === 'running'));
    expect(events[0]).toMatchObject({ sessionId: 'b', stageId: id, toolCallId: 'run-b' });
    watcher.observeToolUpdate('a', 'duplicate', { content: [{ type: 'content', content: { type: 'text', text: `stage_id: ${id}` } }] });
    watcher.stopSession('b');

    await fs.copyFile(path.join(FIXTURES, 'ok', 'round-1', 'summary.json'), path.join(stageDir, 'round-1', 'summary.json'));
    await fs.copyFile(path.join(FIXTURES, 'ok', 'summary.json'), path.join(stageDir, 'summary.json'));
    await waitFor(() => events.some((event) => event.stage.status === 'ok'));
    expect(watcher.getSessionId(id)).toBe('b');
    expect(events.every((event) => event.sessionId === 'b')).toBe(true);
    expect(watcher.getStageLinksForSession('a')).toEqual([]);
    expect(watcher.getStageLinksForSession('other')).toEqual([]);
  });

  it('restores persisted ownership, watches incomplete stages and skips old terminal announcements', async () => {
    const stateRoot = await makeTempDir('ai-orch-state-');
    const dataDir = await makeTempDir('ai-orch-data-');
    const repo = await makeTempDir('ai-orch-repo-');
    const stageId = 'st-restored';
    const stageDir = path.join(stateRoot, stageId);
    const ownershipLogPath = path.join(dataDir, 'stage-owners.jsonl');
    const first = new StageWatcher({ stateRoot, ownershipLogPath, pollIntervalMs: 25, onUpdate: () => {} });
    cleanups.push(() => first.close());
    first.startSession('old', repo, null);
    first.observeToolUpdate('old', 'background', { rawInput: { command: 'impl run prompt.md' } });
    await fs.mkdir(path.join(stageDir, 'round-1'), { recursive: true });
    await fs.writeFile(path.join(stageDir, 'repo'), repo);
    await waitFor(() => first.getSessionId(stageId) === 'old');
    first.close();

    const events: StageUpdatedEvent[] = [];
    const restored = new StageWatcher({ stateRoot, ownershipLogPath, pollIntervalMs: 25, onUpdate: (event) => events.push(event) });
    cleanups.push(() => restored.close());
    await restored.loadOwnership();
    expect(restored.getStageLinksForSession('old')).toEqual([{ stageId, toolCallId: 'background' }]);
    expect(await restored.restoreStage('other', repo, null, { stageId, toolCallId: 'other-call' })).toBeNull();
    expect((await restored.restoreStage('old', repo, null, { stageId, toolCallId: null }))?.status).toBe('running');
    await waitFor(() => events.some((event) => event.stage.status === 'running'));

    await fs.copyFile(path.join(FIXTURES, 'ok', 'round-1', 'summary.json'), path.join(stageDir, 'round-1', 'summary.json'));
    await fs.copyFile(path.join(FIXTURES, 'ok', 'summary.json'), path.join(stageDir, 'summary.json'));
    await waitFor(() => events.some((event) => event.stage.status === 'ok'));
    restored.close();

    const replayed: StageUpdatedEvent[] = [];
    const third = new StageWatcher({ stateRoot, ownershipLogPath, pollIntervalMs: 25, onUpdate: (event) => replayed.push(event) });
    cleanups.push(() => third.close());
    await third.loadOwnership();
    expect((await third.restoreStage('old', repo, null, { stageId, toolCallId: null }))?.status).toBe('ok');
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(replayed).toEqual([]);

    third.startSession('old', repo, null);
    const summaryPath = path.join(stageDir, 'summary.json');
    const summary = JSON.parse(await fs.readFile(summaryPath, 'utf8'));
    await fs.writeFile(summaryPath, JSON.stringify({ ...summary, reason: 'ok' }));
    await waitFor(() => replayed.length > 0);
    const settings = defaultNotificationSettings();
    settings.events.stageFinished = true;
    expect(replayed[0]).toMatchObject({ stage: { status: 'ok', reason: 'ok' } });
    expect(createNotificationTracker().evaluate(replayed[0]!, settings)).toBeNull();
  });

  async function keptStageFixture(stageId: string) {
    const stateRoot = await makeTempDir('ai-orch-state-');
    const dataDir = await makeTempDir('ai-orch-data-');
    const repo = await makeTempDir('ai-orch-repo-');
    const stageDir = path.join(stateRoot, stageId);
    await fs.cp(path.join(FIXTURES, 'kept'), stageDir, { recursive: true });
    await fs.writeFile(path.join(stageDir, 'repo'), repo);
    const ownershipLogPath = path.join(dataDir, 'stage-owners.jsonl');
    const openWatcher = () => {
      const watcher = new StageWatcher({ stateRoot, ownershipLogPath, pollIntervalMs: 25, onUpdate: () => {} });
      cleanups.push(() => watcher.close());
      return watcher;
    };
    return { repo, openWatcher };
  }

  it('releases the stages of a deleted session so another session can take them, also after a restart', async () => {
    const stageId = 'kept-after-delete';
    const { repo, openWatcher } = await keptStageFixture(stageId);
    const link = { stageId, toolCallId: null };
    const first = openWatcher();
    expect((await first.restoreStage('a', repo, null, link))?.status).toBe('kept');
    expect(await first.restoreStage('b', repo, null, link)).toBeNull();

    first.forgetSession('a');
    expect(first.getSessionId(stageId)).toBeNull();
    expect((await first.restoreStage('b', repo, null, link))?.status).toBe('kept');
    expect(first.getSessionId(stageId)).toBe('b');
    first.close();

    const reloaded = openWatcher();
    await reloaded.loadOwnership();
    expect(reloaded.getSessionId(stageId)).toBe('b');
    expect(await reloaded.restoreStage('a', repo, null, link)).toBeNull();
  });

  it('releases stages owned by sessions that no longer exist when ownership loads', async () => {
    const stageId = 'kept-after-missing-session';
    const { repo, openWatcher } = await keptStageFixture(stageId);
    const link = { stageId, toolCallId: null };
    const first = openWatcher();
    expect((await first.restoreStage('gone', repo, null, link))?.status).toBe('kept');
    first.close();

    const restarted = openWatcher();
    await restarted.loadOwnership(new Set(['b']));
    expect(restarted.getSessionId(stageId)).toBeNull();
    expect((await restarted.restoreStage('b', repo, null, link))?.status).toBe('kept');
    restarted.close();

    const reloaded = openWatcher();
    await reloaded.loadOwnership();
    expect(reloaded.getSessionId(stageId)).toBe('b');
  });

  it.each([
    ['publish', 'resolved-publish', 'ok'],
    ['discard', 'resolved-discard', 'discarded'],
  ])('refreshes a terminal kept workspace after %s', async (operation, settled, status) => {
    const stateRoot = await makeTempDir('ai-orch-state-');
    const repo = await makeTempDir('ai-orch-repo-');
    const events: StageUpdatedEvent[] = [];
    const watcher = new StageWatcher({ stateRoot, pollIntervalMs: 25, onUpdate: (event) => events.push(event) });
    cleanups.push(() => watcher.close());
    watcher.startSession('owner', repo, null);
    const stageId = 'kept-workspace';
    const stageDir = path.join(stateRoot, stageId);
    await fs.cp(path.join(FIXTURES, 'kept'), stageDir, { recursive: true });
    await fs.writeFile(path.join(stageDir, 'repo'), repo);
    await waitFor(() => events.some((event) => event.stage.status === 'kept'));

    if (operation === 'publish') {
      watcher.observeToolUpdate('owner', 'workspace', {
        rawInput: { command: `/bin/zsh -lc 'V=1 impl workspace ${stageId} publish'` }, status: 'completed',
      });
    }
    const disposition = operation === 'publish' ? 'published' : 'discarded';
    await fs.writeFile(path.join(stageDir, 'round-1/disposition'), `${disposition}\n`);
    for (const file of ['round-1/resolved', 'round-1/summary.json', 'summary.json']) {
      await fs.copyFile(path.join(FIXTURES, settled, file), path.join(stageDir, file));
    }
    await waitFor(() => events.some((event) => event.stage.status === status));
    expect(events.at(-1)?.stage).toMatchObject({ workspaceKept: false, published: operation === 'publish' });
    expect(watcher.getStageLinksForSession('owner')).toEqual([{ stageId, toolCallId: null }]);
  });

  it('serves GET /api/stages/:id and GET /api/stages/:id/patch from the server', async () => {
    const dataDir = await makeTempDir('ai-orch-data-');
    const server = await startServer({
      dataDir,
      stateRoot: FIXTURES,
    });
    cleanups.push(() => server.close());

    const headers = { Authorization: `Bearer ${server.token}` };
    const stageRes = await fetch(`http://127.0.0.1:${server.port}/api/stages/ok`, { headers });
    expect(stageRes.status).toBe(200);
    const stage = (await stageRes.json()) as StageView;
    expect(stage.title).toBe('Add greeting helper');
    expect(stage.status).toBe('ok');

    const patchRes = await fetch(`http://127.0.0.1:${server.port}/api/stages/ok/patch`, { headers });
    expect(patchRes.status).toBe(200);
    const patchData = (await patchRes.json()) as {
      stageId: string;
      raw: string;
      files: Array<{ path: string; status: string; added: number; removed: number }>;
    };
    expect(patchData.stageId).toBe('ok');
    expect(patchData.files).toHaveLength(3);

    const missingRes = await fetch(`http://127.0.0.1:${server.port}/api/stages/no-such-stage`, { headers });
    expect(missingRes.status).toBe(404);

    const badRes = await fetch(`http://127.0.0.1:${server.port}/api/stages/..`, { headers });
    expect([400, 404]).toContain(badRes.status);
  });
});
