import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createImplRunner, type ImplRunner } from '../../server/cli/implRunner.js';
import { createWorkspaceActions } from '../../server/impl/workspaceActions.js';
import { workspaceSelection } from '../../shared/workspace.js';
import type { StageView } from '../../shared/types.js';

describe('impl runner limits', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-impl-runner-')));
    await fs.mkdir(path.join(root, 'bin'));
    await fs.writeFile(
      path.join(root, 'bin', 'impl'),
      ['#!/bin/sh', 'sleep 0.5', 'head -c 3145728 /dev/zero | tr "\\0" x', 'echo', 'echo finished'].join('\n'),
      { mode: 0o700 },
    );
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('stops a command at its time limit but lets a state-changing command run to the end', async () => {
    const run = createImplRunner({ aiHome: root, stateRoot: path.join(root, 'state'), getPath: async () => '/usr/bin:/bin' });

    const limited = await run(['workspace'], { timeoutMs: 100 });
    expect(limited.error).toMatch(/time limit/);

    const finished = await run(['workspace'], { timeoutMs: 100, runToEnd: true });
    expect(finished.code).toBe(0);
    expect(finished.error).toBeNull();
    expect(finished.stdout.length).toBeGreaterThan(3 * 1024 * 1024);
    expect(finished.stdout.trimEnd().endsWith('finished')).toBe(true);
  });
});

describe('workspace action limits', () => {
  const stage = {
    id: 'st-1',
    repo: '/work/repo',
    status: 'kept',
    updatedAt: '2026-01-01T00:00:00Z',
    workspaceKept: true,
    workspaceState: 'kept',
    disposition: null,
    resolved: false,
    nextAction: 'impl workspace st-1 show',
    rounds: [{ n: 1, startedAt: '2026-01-01T00:00:00Z', endedAt: '2026-01-01T00:01:00Z', status: 'done' }],
  } as unknown as StageView;
  const status = JSON.stringify({
    schema: 1,
    stages: [{ stage_id: 'st-1', running: false, workspace_kept: true, unfinished_publish: false, last_round: { round: 1 } }],
  });

  it('runs publish and discard to the end and gives show a long read-only limit', async () => {
    const runImpl = vi.fn<ImplRunner>(async (args) => ({
      code: 0, stdout: args[0] === 'status' ? status : '', stderr: '', error: null,
    }));
    const runAction = createWorkspaceActions(runImpl, '/state');
    const owned = { id: 'st-1', checkout: '/work/repo', read: async () => stage, refresh: () => {} };
    const selection = workspaceSelection(stage)!;

    for (const action of ['publish', 'discard', 'show'] as const) {
      runImpl.mockClear();
      const result = await runAction(owned, { action, round: selection.round, guard: selection.guard });
      expect(result.status, action).toBe(200);
      const workspaceCall = runImpl.mock.calls.find(([args]) => args[0] === 'workspace');
      expect(workspaceCall?.[1], action).toEqual(action === 'show' ? { timeoutMs: 120_000 } : { runToEnd: true });
      const statusCall = runImpl.mock.calls.find(([args]) => args[0] === 'status');
      if (action !== 'show') expect(statusCall?.[1]?.timeoutMs, action).toBeGreaterThanOrEqual(120_000);
    }
  });
});
