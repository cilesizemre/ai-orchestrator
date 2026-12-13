import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PlanUpdatedEvent } from '../../shared/protocol.js';
import { PlanWatcher, readPlan } from '../../server/impl/planReader.js';

const POLL_MS = 30;
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-plan-'));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for condition');
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, POLL_MS * 6));
}

function planJson(done: boolean[]): string {
  return JSON.stringify({
    schema: 1,
    tasks: done.map((isDone, index) => ({ id: String(index + 1), title: `Task ${index + 1}`, done: isDone })),
    updated_at: '2026-11-27T12:00:00Z',
  });
}

async function writeAtomic(filePath: string, content: string): Promise<void> {
  const tmpPath = `${filePath}.tmp`;
  await fs.writeFile(tmpPath, content, 'utf8');
  await fs.rename(tmpPath, filePath);
}

function startWatcher(): { watcher: PlanWatcher; events: PlanUpdatedEvent[] } {
  const events: PlanUpdatedEvent[] = [];
  const watcher = new PlanWatcher({ pollIntervalMs: POLL_MS, onUpdate: (event) => events.push(event) });
  cleanups.push(() => watcher.close());
  return { watcher, events };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

describe('readPlan', () => {
  it('reads a valid plan and maps updated_at', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'plan.json');
    await fs.writeFile(
      filePath,
      JSON.stringify({
        schema: 1,
        tasks: [
          { id: '1', title: 'Add parser', done: true, extra: 'ignored' },
          { id: '2', title: 'Wire parser', done: false },
        ],
        updated_at: '2026-11-27T12:00:00Z',
      }),
      'utf8',
    );

    expect(await readPlan(filePath)).toEqual({
      tasks: [
        { id: '1', title: 'Add parser', done: true },
        { id: '2', title: 'Wire parser', done: false },
      ],
      updatedAt: '2026-11-27T12:00:00Z',
    });
  });

  it('uses null for a missing updated_at', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'plan.json');
    await fs.writeFile(filePath, JSON.stringify({ schema: 1, tasks: [] }), 'utf8');

    expect(await readPlan(filePath)).toEqual({ tasks: [], updatedAt: null });
  });

  it('returns null for a missing file', async () => {
    const dir = await makeTempDir();
    expect(await readPlan(path.join(dir, 'plan.json'))).toBeNull();
  });

  it('returns null for invalid JSON or a wrong shape', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'plan.json');
    const invalid = [
      '{not json',
      JSON.stringify([]),
      JSON.stringify({ schema: 2, tasks: [] }),
      JSON.stringify({ schema: 1, tasks: {} }),
      JSON.stringify({ schema: 1, tasks: [{ id: 1, title: 'Numeric id', done: false }] }),
      JSON.stringify({
        schema: 1,
        tasks: [
          { id: '1', title: 'Good', done: false },
          { id: '2', title: 'Bad', done: 'no' },
        ],
      }),
    ];
    for (const content of invalid) {
      await fs.writeFile(filePath, content, 'utf8');
      expect(await readPlan(filePath)).toBeNull();
    }
  });
});

describe('PlanWatcher', () => {
  it('emits when the plan is created and when it changes, not on an identical rewrite', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'plan.json');
    const { watcher, events } = startWatcher();

    watcher.watch('s1', filePath);
    watcher.watch('s1', filePath);
    await settle();
    expect(events).toEqual([]);

    await writeAtomic(filePath, planJson([false, false]));
    await waitFor(() => events.length === 1);
    expect(events[0]).toEqual({
      type: 'plan.updated',
      sessionId: 's1',
      plan: {
        tasks: [
          { id: '1', title: 'Task 1', done: false },
          { id: '2', title: 'Task 2', done: false },
        ],
        updatedAt: '2026-11-27T12:00:00Z',
      },
    });

    await writeAtomic(filePath, planJson([false, false]));
    await settle();
    expect(events).toHaveLength(1);

    await writeAtomic(filePath, planJson([true, false]));
    await waitFor(() => events.length === 2);
    expect(events[1]?.plan?.tasks[0]?.done).toBe(true);
  });

  it('emits a null plan when the file goes away', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'plan.json');
    await writeAtomic(filePath, planJson([false]));
    const { watcher, events } = startWatcher();

    watcher.watch('s1', filePath);
    await waitFor(() => events.length === 1);

    await fs.rm(filePath);
    await waitFor(() => events.length === 2);
    expect(events[1]).toEqual({ type: 'plan.updated', sessionId: 's1', plan: null });
  });

  it('picks up a plan whose directory did not exist at watch time', async () => {
    const root = await makeTempDir();
    const dir = path.join(root, 'later');
    const filePath = path.join(dir, 'plan.json');
    const { watcher, events } = startWatcher();

    watcher.watch('s1', filePath);
    await settle();
    await fs.mkdir(dir);
    await writeAtomic(filePath, planJson([false]));

    await waitFor(() => events.length === 1);
    expect(events[0]?.plan?.tasks).toHaveLength(1);
  });

  it('stops emitting after unwatch', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'plan.json');
    const { watcher, events } = startWatcher();

    watcher.watch('s1', filePath);
    await writeAtomic(filePath, planJson([false]));
    await waitFor(() => events.length === 1);

    watcher.unwatch('s1');
    await writeAtomic(filePath, planJson([true]));
    await settle();
    expect(events).toHaveLength(1);
  });

  it('stops every session on close', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'plan.json');
    const { watcher, events } = startWatcher();

    watcher.close();
    watcher.watch('s1', filePath);
    await writeAtomic(filePath, planJson([false]));
    await settle();
    expect(events).toEqual([]);
  });
});
