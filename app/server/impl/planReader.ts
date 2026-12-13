import fsSync, { type FSWatcher } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { PlanUpdatedEvent } from '../../shared/protocol.js';
import { EvidenceCache, evidenceStat, fileRevision } from '../fileEvidence.js';
import type { PlanTask, PlanView } from '../../shared/types.js';

export interface PlanWatcherOptions {
  pollIntervalMs?: number;
  onUpdate: (event: PlanUpdatedEvent) => void;
}

interface WatchedPlan {
  sessionId: string;
  filePath: string;
  dirWatcher: FSWatcher | null;
  pollTimer: ReturnType<typeof setInterval>;
  lastSerialized: string;
  inFlight: boolean;
  pendingTick: boolean;
  stopped: boolean;
}

const DEFAULT_POLL_MS = 2_000;
const NO_PLAN = JSON.stringify(null);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPlanTask(value: unknown): value is PlanTask {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.title === 'string' &&
    typeof value.done === 'boolean'
  );
}

export function parsePlan(value: unknown): PlanView | null {
  if (!isRecord(value) || value.schema !== 1 || !Array.isArray(value.tasks)) {
    return null;
  }
  if (!value.tasks.every(isPlanTask)) {
    return null;
  }
  return {
    tasks: value.tasks.map((task) => ({ id: task.id, title: task.title, done: task.done })),
    updatedAt: typeof value.updated_at === 'string' ? value.updated_at : null,
  };
}

const planEvidence = new EvidenceCache<PlanView | null>(128);

export async function readPlan(filePath: string): Promise<PlanView | null> {
  const stat = await evidenceStat(filePath);
  if (!stat?.isFile()) return null;
  return planEvidence.read(filePath, fileRevision(stat), async () => {
    try {
      return parsePlan(JSON.parse(await fs.readFile(filePath, 'utf8')));
    } catch {
      return null;
    }
  });
}

export class PlanWatcher {
  private readonly pollIntervalMs: number;
  private readonly onUpdate: (event: PlanUpdatedEvent) => void;
  private readonly watched = new Map<string, WatchedPlan>();
  private closed = false;

  constructor(opts: PlanWatcherOptions) {
    this.pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_MS;
    this.onUpdate = opts.onUpdate;
  }

  watch(sessionId: string, filePath: string): void {
    if (this.closed || this.watched.has(sessionId)) {
      return;
    }
    const entry: WatchedPlan = {
      sessionId,
      filePath,
      dirWatcher: null,
      pollTimer: setInterval(() => {
        this.scheduleTick(entry);
      }, this.pollIntervalMs),
      lastSerialized: NO_PLAN,
      inFlight: false,
      pendingTick: false,
      stopped: false,
    };
    entry.pollTimer.unref();
    this.watched.set(sessionId, entry);
    this.scheduleTick(entry);
  }

  unwatch(sessionId: string): void {
    const entry = this.watched.get(sessionId);
    if (!entry) {
      return;
    }
    entry.stopped = true;
    clearInterval(entry.pollTimer);
    this.closeDirWatch(entry);
    this.watched.delete(sessionId);
  }

  close(): void {
    this.closed = true;
    for (const sessionId of [...this.watched.keys()]) {
      this.unwatch(sessionId);
    }
  }

  private ensureDirWatch(entry: WatchedPlan): void {
    if (entry.stopped || entry.dirWatcher) {
      return;
    }
    const fileName = path.basename(entry.filePath);
    try {
      const watcher = fsSync.watch(path.dirname(entry.filePath), (_event, changed) => {
        if (changed === null || changed === fileName) {
          this.scheduleTick(entry);
        }
      });
      watcher.on('error', () => {
        this.closeDirWatch(entry);
      });
      entry.dirWatcher = watcher;
    } catch {
    }
  }

  private closeDirWatch(entry: WatchedPlan): void {
    try {
      entry.dirWatcher?.close();
    } catch {
    }
    entry.dirWatcher = null;
  }

  private scheduleTick(entry: WatchedPlan): void {
    if (entry.stopped) {
      return;
    }
    if (entry.inFlight) {
      entry.pendingTick = true;
      return;
    }
    entry.inFlight = true;
    void this.refresh(entry).finally(() => {
      entry.inFlight = false;
      if (entry.pendingTick) {
        entry.pendingTick = false;
        this.scheduleTick(entry);
      }
    });
  }

  private async refresh(entry: WatchedPlan): Promise<void> {
    this.ensureDirWatch(entry);
    const plan = await readPlan(entry.filePath);
    if (entry.stopped) {
      return;
    }
    const serialized = JSON.stringify(plan);
    if (serialized === entry.lastSerialized) {
      return;
    }
    entry.lastSerialized = serialized;
    this.onUpdate({ type: 'plan.updated', sessionId: entry.sessionId, plan });
  }
}
