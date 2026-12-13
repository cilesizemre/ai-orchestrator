import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildActivity } from '../../server/activity/activity.js';
import { parseStage } from '../../server/impl/stageParser.js';
import type { LoggedEvent, Team } from '../../shared/types.js';
import { computeSessionTotals } from '../../web/panel/sessionTotals.js';

const fixtures = path.resolve(import.meta.dirname, '../fixtures/stages');
const tempDirs: string[] = [];
const team: Team = {
  coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto' },
  implementers: [],
};

function patch(file: string, ...lines: string[]): string {
  return `diff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}\n`).join('')}`;
}

async function makeStage() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'app2-files-'));
  tempDirs.push(dir);
  return dir;
}

async function writeRound(dir: string, n: number, files: string, summary?: Record<string, unknown>) {
  const round = path.join(dir, `round-${n}`);
  await fs.mkdir(round);
  await fs.writeFile(path.join(round, 'changes.patch'), files);
  if (summary) {
    await fs.writeFile(path.join(round, 'summary.json'), JSON.stringify({
      round: n,
      backend: 'codex',
      started_at: `2026-11-29T10:0${n}:00Z`,
      ended_at: `2026-11-29T10:0${n}:30Z`,
      ...summary,
    }));
  }
  return round;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('activity file evidence', () => {
  it.each([
    ['retained', 'src/client.ts', false, 'kept'],
    ['foreign-held', 'src/errors.ts', false, 'foreign'],
    ['resolved-discard', 'src/config.ts', false, 'discarded'],
    ['resolved-publish', 'src/client.ts', true, undefined],
  ])('shows the actual %s fixture edit with its publication state', async (fixture, file, applied, notAppliedReason) => {
    const stage = await parseStage(path.join(fixtures, fixture));
    const activity = buildActivity([], [stage], [], team, null);
    const match = activity.files.find((row) => row.path === file);
    expect(match && [match.round, match.applied, match.notAppliedReason, match.changedAt]).toEqual([
      1, applied, notAppliedReason, applied || fixture === 'resolved-discard' ? stage.updatedAt : stage.rounds[0]?.endedAt,
    ]);
  });

  it.each(['retained', 'discarded'])(
    'preserves explicit publication from a failed round when a later round is %s',
    async (disposition) => {
      const dir = await makeStage();
      await writeRound(dir, 1, patch('src/broken.ts', 'kept in repo'), {
        status: 'failed', provider_status: 'failed', disposition: 'published',
      });
      const last = await writeRound(dir, 2, patch('src/broken.ts', 'held back', 'held back again'), { status: 'ok', disposition });
      if (disposition === 'discarded') {
        await fs.writeFile(path.join(last, 'reverted.patch'), patch('src/discarded.ts', 'discarded now'));
      }
      await fs.writeFile(path.join(dir, 'changes.patch'), patch('src/unattributed.ts', 'cumulative snapshot'));
      await fs.writeFile(path.join(dir, 'summary.json'), JSON.stringify({
        rounds: [1, 2], final_status: disposition === 'retained' ? 'kept' : 'discarded', published: false,
      }));
      const stage = await parseStage(dir);
      const activity = buildActivity([], [stage], [], team, null);
      const { fileCount, added, removed } = computeSessionTotals(activity, [stage], null);
      expect({
        cumulative: stage.files.map((file) => file.path),
        rows: activity.files.map((file) => [file.path, file.round, file.applied, file.notAppliedReason]),
        fileCount, added, removed,
      }).toEqual({
        cumulative: ['src/unattributed.ts'],
        rows: [
          ['src/broken.ts', 1, true, undefined],
          disposition === 'retained'
            ? ['src/broken.ts', 2, false, 'kept']
            : ['src/discarded.ts', 2, false, 'discarded'],
        ],
        fileCount: 1, added: 1, removed: 0,
      });
    },
  );

  it('prefers an empty discard record to a previous snapshot', async () => {
    const dir = await makeStage();
    const round = await writeRound(dir, 1, patch('stale.txt', 'stale'), { status: 'ok', disposition: 'discarded' });
    await fs.writeFile(path.join(round, 'reverted.patch'), '');
    await fs.writeFile(path.join(dir, 'changes.patch'), patch('stale.txt', 'stale'));
    const stage = await parseStage(dir);
    expect(buildActivity([], [stage], [], team, null).files).toEqual([]);
  });

  it('uses cumulative evidence only for missing paths from a prior published round', async () => {
    const dir = await makeStage();
    const prior = await writeRound(dir, 1, '', { status: 'failed', disposition: 'published' });
    await fs.unlink(path.join(prior, 'changes.patch'));
    await writeRound(dir, 2, patch('src/known.ts', 'independent round evidence'), { status: 'ok', disposition: 'published' });
    await writeRound(dir, 3, patch('src/held.ts', 'unpublished snapshot'), { status: 'ok', disposition: 'retained' });
    await fs.writeFile(path.join(dir, 'changes.patch'), [
      patch('src/missing.ts', 'published before the round patch was removed'),
      patch('src/known.ts', 'wider', 'cumulative', 'diff'),
    ].join(''));
    const stage = await parseStage(dir);
    const rows = buildActivity([], [stage], [], team, null).files;
    expect(rows.map((file) => [file.path, file.round, file.applied, file.added]).sort()).toEqual([
      ['src/held.ts', 3, false, 1],
      ['src/known.ts', 2, true, 1],
      ['src/missing.ts', 1, true, 1],
    ]);
  });

  it('keeps retained evidence unapplied until publication is recorded', async () => {
    const dir = await makeStage();
    await writeRound(dir, 1, patch('retained.txt', 'private'), {
      status: 'ok', disposition: 'retained', resolved: 'workspace publish',
    });
    const stage = await parseStage(dir);
    expect(buildActivity([], [stage], [], team, null).files[0]).toMatchObject({
      path: 'retained.txt', applied: false, notAppliedReason: 'kept',
    });
  });

  it('shows a current snapshot as pending while keeping prior publication', async () => {
    const dir = await makeStage();
    await writeRound(dir, 1, patch('published.txt', 'published'), { status: 'ok', disposition: 'published' });
    await writeRound(dir, 2, patch('pending.txt', 'pending'));
    const stage = await parseStage(dir);
    expect(buildActivity([], [stage], [], team, null).files.map((file) => [file.path, file.applied, file.notAppliedReason]))
      .toEqual([['published.txt', true, undefined], ['pending.txt', false, 'running']]);
  });

  it.each(['failed', 'foreign', 'quota'])('keeps unapplied legacy %s files out of totals', async (status) => {
    const dir = await makeStage();
    await fs.writeFile(path.join(dir, 'changes.patch'), patch('unpublished.txt', 'unpublished'));
    await fs.writeFile(path.join(dir, 'summary.json'), JSON.stringify({ final_status: status }));
    const stage = await parseStage(dir);
    const activity = buildActivity([], [stage], [], team, null);
    expect(activity.files[0]).toMatchObject({ path: 'unpublished.txt', applied: false, notAppliedReason: status });
  });

  it('honors completed direct edits and uses the latest repeated change', () => {
    function edit(seq: number, status: string, body: string): LoggedEvent {
      return {
        seq, at: `2026-11-29T10:00:0${seq}Z`, dir: 'in', kind: 'session/update',
        payload: { params: { update: {
          sessionUpdate: 'tool_call', toolCallId: String(seq), kind: 'edit', status,
          content: [{ type: 'diff', path: 'direct.ts', newText: body }],
        } } },
      };
    }
    const activity = buildActivity([
      edit(1, 'completed', 'initial'), edit(2, 'completed', 'updated\nagain'), edit(3, 'in_progress', 'pending'),
    ], [], [], team, null);
    const { fileCount, added } = computeSessionTotals(activity, [], null);
    expect({ rows: activity.files.map((file) => [file.applied, file.notAppliedReason]), fileCount, added }).toEqual({
      rows: [[true, undefined], [true, undefined], [false, 'running']], fileCount: 1, added: 2,
    });
  });
});
