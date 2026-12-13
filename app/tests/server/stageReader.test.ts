import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { StageReader } from '../../server/impl/stageReader.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-stage-reader-'));
  tempDirs.push(root);
  const stateRoot = path.join(root, 'state folder');
  const aiHome = path.join(root, 'app install');
  const id = 'stage-123';
  const stageDir = path.join(stateRoot, id);
  const roundDir = path.join(stageDir, 'round-1');
  await fs.mkdir(roundDir, { recursive: true });
  await fs.mkdir(path.join(aiHome, 'bin'), { recursive: true });
  await fs.writeFile(path.join(roundDir, 'backend'), 'opencode\n');
  await fs.writeFile(path.join(stageDir, 'repo'), root);
  await fs.writeFile(path.join(aiHome, 'bin', 'impl'), [
    '#!/bin/bash',
    'printf "%s\\n" "$#" "$@" "$PATH" "$AI_ORCHESTRATOR_STATE_ROOT" >> "$CAPTURE_ROOT/calls"',
    'if [ -f "$CAPTURE_ROOT/fail" ]; then exit 1; fi',
    '/bin/cat "$CAPTURE_ROOT/response"',
  ].join('\n'), { mode: 0o700 });
  const response = (round: number, running = false) => JSON.stringify({
    schema: 1,
    stages: [{ stage_id: 'some-other-stage', running: true, last_round: { round } }, {
      stage_id: id, running, last_round: { round },
      workspace_kept: true, workspace_state: 'interrupted', next_action: `impl workspace ${id} show`,
    }],
  });
  await fs.writeFile(path.join(root, 'response'), response(1));

  let now = Date.now();
  const reader = new StageReader({
    stateRoot,
    aiHome,
    getPath: async () => '/login/bin:/usr/bin:/bin',
    getBaseEnv: () => ({ CAPTURE_ROOT: root, HOME: root, AI_ORCHESTRATOR_STATE_ROOT: '/ignored' }),
    now: () => now,
  });

  return {
    root, reader, response, roundDir, stageDir, stateRoot, id,
    calls: () => fs.readFile(path.join(root, 'calls'), 'utf8').catch(() => ''),
    advance: (ms: number) => { now += ms; },
  };
}

describe('StageReader', () => {
  it('coalesces a quiet stage status probe and executes the installed impl with exact argv and environment', async () => {
    const fixture = await setup();
    expect((await fixture.reader.read(fixture.id))?.status).toBe('running');
    expect(await fixture.calls()).toBe('');

    fixture.advance(11_000);
    const [watchView, activityView] = await Promise.all([
      fixture.reader.read(fixture.id),
      fixture.reader.read(fixture.id),
    ]);
    expect(watchView).toMatchObject({
      id: fixture.id, status: 'interrupted', workspaceKept: true, workspaceState: 'interrupted',
      rounds: [{ n: 1, status: 'interrupted' }],
    });
    expect(activityView).toEqual(watchView);
    expect(await fixture.calls()).toBe(
      ['3', 'status', fixture.id, '--json', '/login/bin:/usr/bin:/bin', fixture.stateRoot, ''].join('\n'),
    );
    expect(await fixture.reader.read('../stage')).toBeNull();
    expect(await fixture.reader.read('none')).toBeNull();
  });

  it('drops stale, failed, and wrong-round probes without shortening the cooldown', async () => {
    const fixture = await setup();
    fixture.advance(12_000);
    expect((await fixture.reader.read(fixture.id))?.status).toBe('interrupted');
    const firstCalls = await fixture.calls();

    await fs.writeFile(path.join(fixture.roundDir, 'stderr.log'), 'new output');
    fixture.advance(9_000);
    expect((await fixture.reader.read(fixture.id))?.status).toBe('running');
    expect(await fixture.calls()).toBe(firstCalls);

    fixture.advance(1_001);
    await fs.writeFile(path.join(fixture.root, 'response'), fixture.response(7));
    expect((await fixture.reader.read(fixture.id))?.status).toBe('running');
    fixture.advance(10_000);
    await fs.writeFile(path.join(fixture.root, 'fail'), 'yes');
    expect((await fixture.reader.read(fixture.id))?.status).toBe('running');
    expect((await fixture.calls()).split('status\n')).toHaveLength(4);
  });

  it('leaves a finalized round intact when CLI status confirms its stage did not write a final summary', async () => {
    const fixture = await setup();
    await fs.writeFile(path.join(fixture.roundDir, 'summary.json'), JSON.stringify({
      schema: 1, stage_id: fixture.id, round: 1, status: 'quota', backend: 'opencode',
    }));
    await fs.writeFile(path.join(fixture.stageDir, 'summary.json'), JSON.stringify({
      schema: 1, stage_id: 'old-stage-name', rounds: [], final_status: 'ok',
    }));

    fixture.advance(12_000);
    expect(await fixture.reader.read(fixture.id)).toMatchObject({
      id: fixture.id, status: 'interrupted', rounds: [{ n: 1, status: 'quota' }],
    });
    expect(await fixture.calls()).toContain(`status\n${fixture.id}\n--json\n`);
  });
});
