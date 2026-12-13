import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { stageIsApplied, type Team } from '../../shared/types.js';
import { implExitText, parseStage } from '../../server/impl/stageParser.js';

const FIXTURES = path.resolve(import.meta.dirname, '../fixtures/stages');
const tempDirs: string[] = [];

async function makeTempCopy(fixtureName: string): Promise<string> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-stage-'));
  tempDirs.push(base);
  const dest = path.join(base, fixtureName);
  await fs.cp(path.join(FIXTURES, fixtureName), dest, { recursive: true });
  return dest;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('parseStage', () => {
  it('parses the ok fixture with title, score, cost, and file changes', async () => {
    const view = await parseStage(path.join(FIXTURES, 'ok'));

    expect(view.id).toMatch(/^st-/);
    expect(view.repo).toBe('/tmp/fixture-repo');
    expect(view.title).toBe('Add greeting helper');
    expect(view.status).toBe('ok');
    expect(view.skipped).toEqual([]);
    expect(view.rounds).toHaveLength(1);
    expect(view.rounds[0]).toMatchObject({
      n: 1,
      backend: 'stub',
      model: 'opencode-go/glm-5.3',
      effort: { requested: 'high', applied: 'high', limit: null, clamped: false },
      overLimit: false,
      score: 32,
      status: 'ok',
      costUsd: 0.04,
      tokens: null,
      fallbacks: [],
    });
    expect(view.rounds[0]?.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(view.rounds[0]?.endedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    expect(view.files).toEqual([
      { path: 'README', added: 1, removed: 1, status: 'modified', round: 1 },
      { path: 'old.txt', added: 0, removed: 1, status: 'deleted', round: 1 },
      { path: 'src/greet.ts', added: 1, removed: 0, status: 'added', round: 1 },
    ]);
  });

  it('parses the quota-then-ok fixture with two rounds, fallback line, and tokens', async () => {
    const view = await parseStage(path.join(FIXTURES, 'quota-then-ok'));

    expect(view.title).toBe('Implement retry logic');
    expect(view.status).toBe('ok');
    expect(view.rounds).toHaveLength(2);
    expect(view.rounds[0]).toMatchObject({
      n: 1,
      backend: 'stub1',
      status: 'quota',
      overLimit: false,
    });
    expect(view.rounds[1]).toMatchObject({
      n: 2,
      backend: 'stub2',
      status: 'ok',
      tokens: 'in 12000, out 850',
      fallbacks: ['fallback: stub1 quota -> stub2'],
      overLimit: false,
    });
    expect(view.files).toEqual([
      { path: 'src/retry.ts', added: 1, removed: 0, status: 'added', round: 2 },
    ]);
  });

  it('parses the clamped fixture with clamped true and overLimit false', async () => {
    const view = await parseStage(path.join(FIXTURES, 'clamped'));

    expect(view.title).toBe('Refactor parser');
    expect(view.status).toBe('ok');
    expect(view.rounds[0]?.effort).toEqual({
      requested: 'max',
      applied: 'medium',
      limit: 'medium',
      clamped: true,
    });
    expect(view.rounds[0]?.overLimit).toBe(false);
  });

  it('parses the failed fixture with failed stage and round status', async () => {
    const view = await parseStage(path.join(FIXTURES, 'failed'));

    expect(view.title).toBe('Fix build script');
    expect(view.status).toBe('failed');
    expect(view.rounds).toHaveLength(1);
    expect(view.rounds[0]?.status).toBe('failed');
  });

  it('parses a foreign stage with its reason and leaves reason null when summary.json has none', async () => {
    const dir = await makeTempCopy('failed');
    const stagePath = path.join(dir, 'summary.json');
    const roundPath = path.join(dir, 'round-1', 'summary.json');
    const stage = JSON.parse(await fs.readFile(stagePath, 'utf8')) as Record<string, unknown>;
    const round = JSON.parse(await fs.readFile(roundPath, 'utf8')) as Record<string, unknown>;
    stage.final_status = 'foreign';
    stage.exit_code = 6;
    stage.reason = 'foreign_model';
    round.status = 'foreign';
    round.provider_status = 'quota';
    await fs.writeFile(stagePath, JSON.stringify(stage, null, 2), 'utf8');
    await fs.writeFile(roundPath, JSON.stringify(round, null, 2), 'utf8');

    const view = await parseStage(dir);
    expect(view.status).toBe('foreign');
    expect(view.reason).toBe('foreign_model');
    expect(view.rounds[0]?.status).toBe('foreign');

    expect((await parseStage(path.join(FIXTURES, 'failed'))).reason).toBeNull();
  });

  it('parses kept and discarded stage statuses with their reasons', async () => {
    const dir = await makeTempCopy('ok');
    const stagePath = path.join(dir, 'summary.json');
    const stage = JSON.parse(await fs.readFile(stagePath, 'utf8')) as Record<string, unknown>;
    stage.final_status = 'kept';
    stage.exit_code = 9;
    stage.reason = 'workspace_kept';
    stage.published = false;
    await fs.writeFile(stagePath, JSON.stringify(stage, null, 2), 'utf8');

    const kept = await parseStage(dir);
    expect(kept.status).toBe('kept');
    expect(kept.reason).toBe('workspace_kept');

    stage.final_status = 'discarded';
    stage.reason = 'workspace_discarded';
    await fs.writeFile(stagePath, JSON.stringify(stage, null, 2), 'utf8');

    const discarded = await parseStage(dir);
    expect(discarded.status).toBe('discarded');
    expect(discarded.reason).toBe('workspace_discarded');
  });

  it.each([
    ['retained', 'kept', 9, null, 'retained', null, true, 'ok'],
    ['refused', 'kept', 9, false, 'refused', null, true, 'ok'],
    ['kept', 'kept', 9, false, 'retained', null, true, 'ok'],
    ['foreign-held', 'foreign', 6, false, 'retained', null, true, 'ok'],
    ['interrupted', 'interrupted', 143, false, null, null, true, 'failed'],
    ['resolved-publish', 'ok', 0, true, 'published', 'workspace publish', false, 'ok'],
    ['resolved-discard', 'discarded', 9, false, 'discarded', 'workspace discard', false, 'ok'],
    ['discarded', 'discarded', 9, false, 'discarded', 'workspace discard', false, 'ok'],
    ['published', 'ok', 0, true, 'published', null, false, 'ok'],
  ])('parses the %s stage workspace and provider record', async (
    name, status, exitCode, published, disposition, resolved, workspaceKept, providerStatus,
  ) => {
    const dir = path.join(FIXTURES, name);
    const repo = (await fs.readFile(path.join(dir, 'repo'), 'utf8')).trim();
    const view = await parseStage(dir);

    expect(view).toMatchObject({
      repo, status, exitCode, published, disposition, resolved, workspaceKept, providerStatus,
      rounds: [{ disposition, resolved, providerStatus }],
    });
  });

  it('keeps an explicit signal interruption at round level', async () => {
    const view = await parseStage(path.join(FIXTURES, 'interrupted'));

    expect(view.rounds[0]?.status).toBe('interrupted');
  });

  it('reads the Go priced lower bound and notes from the published fixture', async () => {
    const view = await parseStage(path.join(FIXTURES, 'published'));

    expect(view.rounds[0]).toMatchObject({
      costUsd: 0.03,
      costBasis: 'estimate_go_cap',
      costLowerBound: true,
      notes: expect.arrayContaining(['est_go_usage_complete: false']),
    });
  });

  it.each([
    [{ est_deepseek_cost_usd: null, est_deepseek_priced_usd: 0.12, est_deepseek_complete: false }, 0.12, 'estimate_deepseek_peak', true],
    [{ est_deepseek_cost_usd: 0.17, est_deepseek_priced_usd: 0.12, est_deepseek_complete: true }, 0.17, 'estimate_deepseek_peak', false],
    [{ api_equivalent_cost_usd: 4.10 }, 4.10, 'api_equivalent_not_billed', false],
  ])('reads the cost basis for %j', async (cost, costUsd, costBasis, costLowerBound) => {
    const dir = await makeTempCopy('published');
    const roundPath = path.join(dir, 'round-1', 'summary.json');
    const round = JSON.parse(await fs.readFile(roundPath, 'utf8')) as Record<string, unknown>;
    await fs.writeFile(roundPath, JSON.stringify({ ...round, cost }));

    expect((await parseStage(dir)).rounds[0]).toMatchObject({ costUsd, costBasis, costLowerBound });
  });

  it('carries both the provider session and reported model evidence', async () => {
    const dir = path.join(FIXTURES, 'foreign-held');
    const round = JSON.parse(await fs.readFile(path.join(dir, 'round-1', 'summary.json'), 'utf8'));
    const view = await parseStage(dir);

    expect(view.rounds[0]).toMatchObject({ sessionId: round.session, actualModels: round.models });
  });

  it('carries skipped pick details and the stored prompt heading when no round ran', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-no-round-'));
    tempDirs.push(dir);
    await fs.writeFile(path.join(dir, 'prompt.md'), 'Setup notes\n\n## Verify pricing\n');
    await fs.writeFile(path.join(dir, 'summary.json'), JSON.stringify({
      final_status: 'quota',
      exit_code: 9,
      reason: 'all_quota',
      rounds: [],
      skipped: [{ backend: 'opencode', model: 'go-model', reason: 'precheck_quota', detail: 'resets 2026-11-29T17:02:00Z' }],
    }));

    expect(await parseStage(dir)).toMatchObject({
      status: 'quota',
      title: 'Verify pricing',
      skipped: [{ detail: 'resets 2026-11-29T17:02:00Z' }],
    });
  });

  it('uses the stage ID when a no-round prompt has no heading', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-no-heading-'));
    tempDirs.push(dir);
    await fs.writeFile(path.join(dir, 'prompt.md'), 'No heading here.\n');

    expect((await parseStage(dir)).title).toBe(`Stage ${path.basename(dir)}`);
  });

  it('accepts a settled older summary that omitted the resolved field', async () => {
    const dir = await makeTempCopy('resolved-publish');
    const stagePath = path.join(dir, 'summary.json');
    const stage = JSON.parse(await fs.readFile(stagePath, 'utf8')) as Record<string, unknown>;
    delete stage.resolved;
    delete stage.published;
    await fs.writeFile(stagePath, JSON.stringify(stage));

    expect(await parseStage(dir)).toMatchObject({
      status: 'ok', disposition: 'published', resolved: 'workspace publish', workspaceKept: false,
    });
  });

  it('uses the recovery command when a kept round has an unfinished publish', async () => {
    const dir = await makeTempCopy('kept');
    const journal = path.join(dir, 'round-1', 'journal');
    await fs.mkdir(journal);
    await fs.writeFile(path.join(journal, 'manifest.json'), '{}');

    const view = await parseStage(dir);
    expect(view).toMatchObject({ status: 'kept', nextAction: `impl workspace ${view.id} recover` });
  });

  it('counts both explicit publication and compatible old successes as applied', async () => {
    const read = (fixture: string) => parseStage(path.join(FIXTURES, fixture));
    const [old, published, kept, failed] = await Promise.all([read('ok'), read('published'), read('retained'), read('failed')]);
    const stages = [old, published, kept, failed, { ...old, published: false }, { ...old, exitCode: 9 }];

    expect(stages.map(stageIsApplied)).toEqual([true, true, false, false, false, false]);
  });

  it('parses the skipped fixture with skipped picks and quota status', async () => {
    const view = await parseStage(path.join(FIXTURES, 'skipped'));

    expect(view.title).toBe('Update docs');
    expect(view.status).toBe('quota');
    expect(view.rounds).toHaveLength(1);
    expect(view.skipped).toEqual([
      { backend: 'stub1', model: 'm1', reason: 'precheck quota' },
      { backend: 'stub2', model: 'm2', reason: 'precheck quota' },
    ]);
  });

  it('flags overLimit true when applied effort exceeds summary limit', async () => {
    const dir = await makeTempCopy('clamped');
    const summaryPath = path.join(dir, 'round-1', 'summary.json');
    const raw = JSON.parse(await fs.readFile(summaryPath, 'utf8')) as {
      effort: { requested: string; applied: string; limit: string; clamped: boolean };
    };
    raw.effort.applied = 'xhigh';
    raw.effort.limit = 'high';
    await fs.writeFile(summaryPath, JSON.stringify(raw, null, 2), 'utf8');

    const view = await parseStage(dir);
    expect(view.rounds[0]?.overLimit).toBe(true);
  });

  it('flags overLimit using the session team maxEffort even when summary limit is null', async () => {
    const dir = await makeTempCopy('ok');
    const summaryPath = path.join(dir, 'round-1', 'summary.json');
    const raw = JSON.parse(await fs.readFile(summaryPath, 'utf8')) as {
      backend: string;
      effort: { requested: string; applied: string; limit: string | null; clamped: boolean };
    };
    raw.backend = 'opencode';
    raw.effort.applied = 'high';
    raw.effort.limit = null;
    await fs.writeFile(summaryPath, JSON.stringify(raw, null, 2), 'utf8');

    const team: Team = {
      coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto' },
      implementers: [{ backend: 'opencode', maxEffort: 'medium' }],
    };

    const view = await parseStage(dir, { team });
    expect(view.rounds[0]?.overLimit).toBe(true);
  });

  it('falls back to plain round files and first line title when summary.json is absent', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-legacy-'));
    tempDirs.push(dir);
    const stageDir = path.join(dir, 'st-legacy-1');
    await fs.mkdir(path.join(stageDir, 'round-1'), { recursive: true });
    await fs.writeFile(path.join(stageDir, 'repo'), '/tmp/legacy-repo\n', 'utf8');
    await fs.writeFile(path.join(stageDir, 'round-1', 'prompt.md'), 'Plain first line title\nMore details\n', 'utf8');
    await fs.writeFile(path.join(stageDir, 'round-1', 'backend'), 'opencode\n', 'utf8');
    await fs.writeFile(path.join(stageDir, 'round-1', 'model'), 'opencode-go/glm-5.3\n', 'utf8');
    await fs.writeFile(path.join(stageDir, 'round-1', 'effort'), 'high\n', 'utf8');
    await fs.writeFile(path.join(stageDir, 'round-1', 'outcome'), 'ok\n', 'utf8');

    const view = await parseStage(stageDir);
    expect(view.id).toBe('st-legacy-1');
    expect(view.repo).toBe('/tmp/legacy-repo');
    expect(view.title).toBe('Plain first line title');
    expect(view.status).toBe('running');
    expect(view.rounds[0]).toMatchObject({
      n: 1,
      backend: 'opencode',
      model: 'opencode-go/glm-5.3',
      effort: { requested: 'high', applied: null, limit: null, clamped: false },
      status: 'running',
    });
  });

  it('exposes a running account from the sidecar and prefers the finalized round identity', async () => {
    const dir = await makeTempCopy('ok');
    const rdir = path.join(dir, 'round-1');
    const roundSummary = path.join(rdir, 'summary.json');
    const raw = JSON.parse(await fs.readFile(roundSummary, 'utf8'));
    await fs.rm(roundSummary);
    await fs.writeFile(path.join(rdir, 'backend'), 'claude\n');
    await fs.writeFile(path.join(rdir, 'subscription.json'), JSON.stringify({
      schema: 1, subscription_id: 'work', account_name: 'Work', context_key: 'private-live-context',
    }));

    const running = await parseStage(dir);
    expect(running.rounds[0]).toMatchObject({ backend: 'claude', subscriptionId: 'work', accountName: 'Work', status: 'running' });
    expect(JSON.stringify(running)).not.toContain('private-live-context');

    await fs.writeFile(roundSummary, JSON.stringify({
      ...raw, backend: 'claude', subscription_id: 'personal', account_name: 'Original Personal', context_key: 'private-summary-context',
    }));
    const completed = await parseStage(dir);
    expect(completed.rounds[0]).toMatchObject({ backend: 'claude', subscriptionId: 'personal', accountName: 'Original Personal', status: 'ok' });
    expect(JSON.stringify(completed)).not.toMatch(/private-live-context|private-summary-context|context_key/);
  });

  it.each([
    { limit: undefined, subscriptionId: 'personal', overLimit: true },
    { limit: undefined, subscriptionId: 'deleted', overLimit: false },
    { limit: null, subscriptionId: 'personal', overLimit: false },
    { limit: 'max', subscriptionId: 'personal', overLimit: false },
    { limit: 'medium', subscriptionId: 'deleted', overLimit: true },
  ])('checks account $subscriptionId using its recorded limit $limit or exact team route', async ({
    limit, subscriptionId, overLimit,
  }) => {
    const dir = await makeTempCopy('ok');
    const file = path.join(dir, 'round-1', 'summary.json');
    const raw = JSON.parse(await fs.readFile(file, 'utf8'));
    await fs.writeFile(file, JSON.stringify({
      ...raw, backend: 'claude', subscription_id: subscriptionId, effort: { ...raw.effort, applied: 'high', limit },
    }));
    const team: Team = {
      coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto' },
      implementers: [
        { backend: 'claude', subscriptionId: 'work', maxEffort: 'low' },
        { backend: 'claude', subscriptionId: 'personal', maxEffort: 'medium' },
      ],
    };
    const round = (await parseStage(dir, { team })).rounds[0];
    expect(round).toMatchObject({ subscriptionId, overLimit });
    expect(round?.effort.limit).toBe(limit);
  });

  it('includes validated skipped account fields while retaining the legacy skipped shape', async () => {
    const dir = await makeTempCopy('skipped');
    const file = path.join(dir, 'summary.json');
    const raw = JSON.parse(await fs.readFile(file, 'utf8'));
    await fs.writeFile(file, JSON.stringify({
      ...raw, skipped: [
        { backend: 'claude', model: 'sonnet', reason: 'precheck_quota', subscription_id: 'work', account_name: 'Work' },
        { backend: 'claude', model: 'sonnet', reason: 'precheck_quota', subscription_id: 'invalid subscription id', account_name: 'Invalid' },
        raw.skipped[1],
      ],
    }));
    expect((await parseStage(dir)).skipped).toEqual([
      { backend: 'claude', model: 'sonnet', reason: 'precheck_quota', subscriptionId: 'work', accountName: 'Work' },
      { backend: 'claude', model: 'sonnet', reason: 'precheck_quota' },
      raw.skipped[1],
    ]);
  });

  it('reads the planned task id from the task file and uses null when it is missing or empty', async () => {
    const withTask = await makeTempCopy('ok');
    await fs.writeFile(path.join(withTask, 'task'), '2\n', 'utf8');
    expect((await parseStage(withTask)).task).toBe('2');

    const emptyTask = await makeTempCopy('failed');
    await fs.writeFile(path.join(emptyTask, 'task'), '  \n', 'utf8');
    expect((await parseStage(emptyTask)).task).toBeNull();

    expect((await parseStage(path.join(FIXTURES, 'ok'))).task).toBeNull();
  });

  it('maps impl exit codes 2 through 9 to plain text', () => {
    for (const code of [2, 3, 4, 5, 6, 7, 8, 9]) {
      const text = implExitText(code);
      expect(text.length).toBeGreaterThan(0);
      expect(text).not.toContain(String(code));
    }
    expect(implExitText(2).toLowerCase()).toContain('usage');
    expect(implExitText(3).toLowerCase()).toContain('repo');
    expect(implExitText(4).toLowerCase()).toContain('credential');
    expect(implExitText(5).toLowerCase()).toContain('failed');
    expect(implExitText(6).toLowerCase()).toContain('model');
    expect(implExitText(7).toLowerCase()).toContain('lock');
    expect(implExitText(8).toLowerCase()).toContain('chain');
    expect(implExitText(9).toLowerCase()).toContain('quota');
  });
});
