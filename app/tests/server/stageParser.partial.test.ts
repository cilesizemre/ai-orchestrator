import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseStage } from '../../server/impl/stageParser.js';

const FIXTURES = path.resolve(import.meta.dirname, '../fixtures/stages');
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-partial-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('parseStage partial and mid-write state', () => {
  it('keeps an outcome-only round running even when the sidecar already says published', async () => {
    const view = await parseStage(path.join(FIXTURES, 'outcome-without-summary'));

    expect(view).toMatchObject({ status: 'running', rounds: [{ status: 'running' }], published: null });
  });

  it('waits for a stage summary after a quota round closes', async () => {
    const root = await makeTempDir();
    const dir = path.join(root, 'st-quota-fallback');
    const round = path.join(dir, 'round-1');
    await fs.mkdir(round, { recursive: true });
    await fs.writeFile(path.join(round, 'summary.json'), JSON.stringify({
      status: 'quota', round: 1, disposition: 'discarded',
    }));

    expect(await parseStage(dir)).toMatchObject({ status: 'running', rounds: [{ status: 'quota' }] });
  });

  it('ignores the prior stage summary after a new resume round has closed', async () => {
    const root = await makeTempDir();
    const dir = path.join(root, 'st-resumed');
    await fs.cp(path.join(FIXTURES, 'published'), dir, { recursive: true });
    const round = path.join(dir, 'round-2');
    await fs.mkdir(round);
    await fs.writeFile(path.join(round, 'summary.json'), JSON.stringify({
      status: 'quota', round: 2, disposition: 'discarded',
    }));

    expect(await parseStage(dir)).toMatchObject({
      status: 'running', reason: null, published: null, rounds: [{ status: 'ok' }, { status: 'quota' }],
    });
  });

  it('ignores prior publication while a resume has recorded new picks but no new round', async () => {
    const root = await makeTempDir();
    const dir = path.join(root, 'st-precheck');
    await fs.cp(path.join(FIXTURES, 'published'), dir, { recursive: true });
    const picks = path.join(dir, 'picks');
    await fs.writeFile(picks, 'opencode:go-model:high\n');
    const now = new Date(Date.now() + 1000);
    await fs.utimes(picks, now, now);

    expect(await parseStage(dir)).toMatchObject({ status: 'running', reason: null, published: null });
  });

  it('does not claim prior success when the same round has a newer resolution marker', async () => {
    const root = await makeTempDir();
    const dir = path.join(root, 'st-resolving');
    await fs.cp(path.join(FIXTURES, 'kept'), dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'round-1', 'resolved'), 'workspace publish\n');

    expect(await parseStage(dir)).toMatchObject({
      status: 'running', published: null, resolved: 'workspace publish', workspaceKept: false,
    });
  });

  it('marks a missing round summary interrupted only with a confirmed stopped probe', async () => {
    const dir = path.join(FIXTURES, 'killed');
    const repo = (await fs.readFile(path.join(dir, 'repo'), 'utf8')).trim();
    const running = await parseStage(dir);
    const stopped = await parseStage(dir, {
      probeStatus: async () => ({
        running: false, workspaceKept: true, workspaceState: 'interrupted', nextAction: 'impl workspace killed show',
      }),
    });

    expect({ running, stopped }).toMatchObject({
      running: { status: 'running', rounds: [{ status: 'running' }] },
      stopped: {
        repo,
        status: 'interrupted',
        reason: 'interrupted',
        workspaceKept: true,
        workspaceState: 'interrupted',
        nextAction: 'impl workspace killed show',
        rounds: [{ status: 'interrupted', startedAt: '2026-11-29T17:58:56Z' }],
      },
    });
  });

  it('keeps running when the status command cannot confirm liveness', async () => {
    const dir = path.join(FIXTURES, 'killed');
    let probed = false;
    const view = await parseStage(dir, {
      probeStatus: async () => {
        probed = true;
        throw new Error('impl unavailable');
      },
    });

    expect({ probed, view }).toMatchObject({ probed: true, view: { status: 'running', rounds: [{ status: 'running' }] } });
  });

  it('uses file activity in the probe and discards a stopped result that raced a log append', async () => {
    const root = await makeTempDir();
    const dir = path.join(root, 'st-log-activity');
    const round = path.join(dir, 'round-1');
    await fs.mkdir(round, { recursive: true });
    const log = path.join(round, 'child.out');
    await fs.writeFile(log, 'working\n');
    const activityAt = (Math.ceil(Date.now() / 1000) + 1) * 1000;
    await fs.utimes(log, activityAt / 1000, activityAt / 1000);
    let evidence: unknown;
    const view = await parseStage(dir, {
      probeStatus: async (request) => {
        evidence = request;
        await fs.appendFile(log, 'still working\n');
        const newer = (activityAt + 1000) / 1000;
        await fs.utimes(log, newer, newer);
        return { running: false };
      },
    });

    expect({ evidence, view }).toMatchObject({
      evidence: { stageId: 'st-log-activity', lastRound: 1, lastChangedAt: activityAt, roundIncomplete: true },
      view: { status: 'running', rounds: [{ status: 'running' }] },
    });
  });

  it('uses a legacy round.start marker time if started_at is absent', async () => {
    const root = await makeTempDir();
    const dir = path.join(root, 'st-legacy-active');
    const round = path.join(dir, 'round-1');
    await fs.mkdir(round, { recursive: true });
    const marker = path.join(round, 'round.start');
    const startedAt = '2026-11-26T14:00:00.000Z';
    await fs.writeFile(marker, '');
    await fs.utimes(marker, new Date(startedAt), new Date(startedAt));

    expect((await parseStage(dir)).rounds[0]).toMatchObject({ status: 'running', startedAt });
  });

  it('treats a round directory without summary.json or outcome as running without throwing', async () => {
    const root = await makeTempDir();
    const stageDir = path.join(root, 'st-running-1');
    await fs.mkdir(path.join(stageDir, 'round-1'), { recursive: true });
    await fs.writeFile(path.join(stageDir, 'repo'), '/tmp/demo\n', 'utf8');
    await fs.writeFile(path.join(stageDir, 'round-1', 'prompt.md'), '# Live stage\n', 'utf8');
    await fs.writeFile(path.join(stageDir, 'round-1', 'backend'), 'agy\n', 'utf8');
    await fs.writeFile(path.join(stageDir, 'round-1', 'model'), 'gemini-4-neon\n', 'utf8');
    await fs.writeFile(path.join(stageDir, 'round-1', 'effort'), 'high\n', 'utf8');

    const view = await parseStage(stageDir);
    expect(view.id).toBe('st-running-1');
    expect(view.title).toBe('Live stage');
    expect(view.status).toBe('running');
    expect(view.rounds).toHaveLength(1);
    expect(view.rounds[0]).toMatchObject({
      n: 1,
      backend: 'agy',
      model: 'gemini-4-neon',
      effort: { requested: 'high', applied: null, limit: null, clamped: false },
      overLimit: false,
      status: 'running',
      score: null,
      costUsd: null,
      tokens: null,
    });
  });

  it('treats a truncated round summary.json and truncated stage summary.json as running without throwing', async () => {
    const root = await makeTempDir();
    const stageDir = path.join(root, 'st-truncated-1');
    await fs.mkdir(path.join(stageDir, 'round-1'), { recursive: true });
    await fs.writeFile(path.join(stageDir, 'repo'), '/tmp/demo\n', 'utf8');
    await fs.writeFile(path.join(stageDir, 'summary.json'), '{"schema": 1, "stage_id": "st-trunc', 'utf8');
    await fs.writeFile(path.join(stageDir, 'round-1', 'prompt.md'), '# Half written\n', 'utf8');
    await fs.writeFile(path.join(stageDir, 'round-1', 'backend'), 'opencode\n', 'utf8');
    await fs.writeFile(path.join(stageDir, 'round-1', 'model'), 'opencode-go/glm-5.3\n', 'utf8');
    await fs.writeFile(path.join(stageDir, 'round-1', 'effort'), 'medium\n', 'utf8');
    await fs.writeFile(path.join(stageDir, 'round-1', 'outcome'), 'ok\n', 'utf8');
    await fs.writeFile(
      path.join(stageDir, 'round-1', 'summary.json'),
      '{"schema": 1, "round": 1, "backend": "open',
      'utf8',
    );

    const view = await parseStage(stageDir);
    expect(view.id).toBe('st-truncated-1');
    expect(view.title).toBe('Half written');
    expect(view.status).toBe('running');
    expect(view.rounds).toHaveLength(1);
    expect(view.rounds[0]?.status).toBe('running');
    expect(view.rounds[0]?.effort.applied).toBeNull();
  });

  it('handles an empty stage directory before round-1 is created', async () => {
    const root = await makeTempDir();
    const stageDir = path.join(root, 'st-empty-1');
    await fs.mkdir(stageDir, { recursive: true });
    await fs.writeFile(path.join(stageDir, 'repo'), '/tmp/demo\n', 'utf8');

    const view = await parseStage(stageDir);
    expect(view.id).toBe('st-empty-1');
    expect(view.status).toBe('running');
    expect(view.rounds).toEqual([]);
    expect(view.files).toEqual([]);
  });
});
