import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { writeFileDurably } from '../durableFile.js';
import {
  isCoordinatorMode,
  type CoordinatorMode,
  type SessionMeta,
  type SessionStatus,
  type Team,
} from '../../shared/types.js';

// Safe session id: letters, digits, hyphens and underscores only.
const SESSION_ID_RE = /^[a-zA-Z0-9_-]+$/;

const LIVE_STATUSES = new Set<SessionStatus>(['running', 'waiting', 'starting']);

type StoredTeam = Omit<Team, 'coordinator'> & {
  coordinator: Omit<Team['coordinator'], 'mode'> & { mode?: unknown };
};

type StoredSessionMeta = Omit<SessionMeta, 'mode' | 'team' | 'doneAt' | 'manualTitle' | 'promptPreview'> & {
  mode?: unknown;
  team: StoredTeam;
  doneAt?: unknown;
  manualTitle?: unknown;
  promptPreview?: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStoredSessionMeta(value: unknown): value is StoredSessionMeta {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.id === 'string' &&
    SESSION_ID_RE.test(value.id) &&
    typeof value.title === 'string' &&
    typeof value.repo === 'string' &&
    isRecord(value.checkout) &&
    isRecord(value.team) &&
    isRecord(value.team.coordinator) &&
    (value.acpSessionId === null || typeof value.acpSessionId === 'string') &&
    typeof value.status === 'string' &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string'
  );
}

function normalizeSessionMeta(value: unknown): SessionMeta | null {
  if (!isStoredSessionMeta(value)) {
    return null;
  }
  const rawMetaMode = value.mode;
  if (rawMetaMode !== undefined && !isCoordinatorMode(rawMetaMode)) {
    return null;
  }
  const rawTeamMode = value.team.coordinator.mode;
  if (rawTeamMode !== undefined && !isCoordinatorMode(rawTeamMode)) {
    return null;
  }
  const rawDoneAt = value.doneAt;
  if (rawDoneAt !== undefined && rawDoneAt !== null && typeof rawDoneAt !== 'string') {
    return null;
  }
  const mode: CoordinatorMode = rawMetaMode ?? rawTeamMode ?? 'auto';
  const teamMode: CoordinatorMode = rawTeamMode ?? mode;
  const doneAt: string | null = typeof rawDoneAt === 'string' ? rawDoneAt : null;
  const { manualTitle, promptPreview, ...session } = value;
  return {
    ...session,
    ...(manualTitle === true ? { manualTitle } : {}),
    ...(typeof promptPreview === 'string' ? { promptPreview } : {}),
    team: {
      ...value.team,
      coordinator: {
        ...value.team.coordinator,
        mode: teamMode,
      },
    },
    mode,
    doneAt,
  };
}

async function writeAtomicJson(filePath: string, data: SessionMeta): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `.session.json.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  try {
    await writeFileDurably(tmpPath, `${JSON.stringify(data, null, 2)}\n`);
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

export class SessionStore {
  private readonly sessionsDir: string;
  private readonly writeQueues = new Map<string, Promise<unknown>>();
  private readonly renamedTitles = new Map<string, string>();

  constructor(dataDir: string) {
    this.sessionsDir = path.join(dataDir, 'sessions');
  }

  static async open(dataDir: string): Promise<SessionStore> {
    const store = new SessionStore(dataDir);
    await store.resetLiveStatuses();
    return store;
  }

  eventLogPath(id: string): string {
    if (!SESSION_ID_RE.test(id)) {
      throw new Error(`Invalid session id: ${id}`);
    }
    return path.join(this.sessionsDir, id, 'events.jsonl');
  }

  planPath(id: string): string {
    if (!SESSION_ID_RE.test(id)) {
      throw new Error(`Invalid session id: ${id}`);
    }
    return path.join(this.sessionsDir, id, 'plan.json');
  }

  attachmentsDir(id: string): string {
    if (!SESSION_ID_RE.test(id)) {
      throw new Error(`Invalid session id: ${id}`);
    }
    return path.join(this.sessionsDir, id, 'attachments');
  }

  private sessionFilePath(id: string): string {
    if (!SESSION_ID_RE.test(id)) {
      throw new Error(`Invalid session id: ${id}`);
    }
    return path.join(this.sessionsDir, id, 'session.json');
  }

  async resetLiveStatuses(): Promise<void> {
    const sessions = await this.list();
    for (const meta of sessions) {
      if (LIVE_STATUSES.has(meta.status)) {
        await this.put({
          ...meta,
          status: 'idle',
          updatedAt: new Date().toISOString(),
        });
      }
    }
  }

  async get(id: string): Promise<SessionMeta | null> {
    if (!SESSION_ID_RE.test(id)) {
      return null;
    }
    const filePath = this.sessionFilePath(id);
    let raw: string;
    try {
      raw = await fs.readFile(filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return null;
      }
      throw err;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      const meta = normalizeSessionMeta(parsed);
      return meta && this.withRenamedTitle(meta);
    } catch {
      return null;
    }
  }

  private async queueWrite<T>(id: string, write: () => Promise<T>): Promise<T> {
    const prev = this.writeQueues.get(id) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(write);
    this.writeQueues.set(id, next);
    try {
      return await next;
    } finally {
      if (this.writeQueues.get(id) === next) {
        this.writeQueues.delete(id);
      }
    }
  }

  withRenamedTitle(meta: SessionMeta): SessionMeta {
    const title = this.renamedTitles.get(meta.id);
    return title === undefined || (title === meta.title && meta.manualTitle === true)
      ? meta
      : { ...meta, title, manualTitle: true };
  }

  async put(meta: SessionMeta): Promise<void> {
    const filePath = this.sessionFilePath(meta.id);
    await this.queueWrite(meta.id, () => writeAtomicJson(filePath, this.withRenamedTitle(meta)));
  }

  async rename(id: string, title: string): Promise<SessionMeta> {
    return this.queueWrite(id, async () => {
      const existing = await this.get(id);
      if (!existing) throw new Error(`Session not found: ${id}`);
      const meta: SessionMeta = { ...existing, title, manualTitle: true };
      await writeAtomicJson(this.sessionFilePath(id), meta);
      this.renamedTitles.set(id, title);
      return meta;
    });
  }

  /** Wait for metadata already queued by streamed agent updates before tearing down storage. */
  async flush(): Promise<void> {
    const errors: unknown[] = [];
    while (this.writeQueues.size > 0) {
      const writes = await Promise.allSettled([...this.writeQueues.values()]);
      for (const write of writes) {
        if (write.status === 'rejected') errors.push(write.reason);
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, 'Failed to persist session metadata');
  }

  async delete(id: string): Promise<void> {
    if (!SESSION_ID_RE.test(id)) {
      throw new Error(`Invalid session id: ${id}`);
    }
    const pending = this.writeQueues.get(id);
    if (pending) {
      await pending.catch(() => {});
    }
    await fs.rm(path.join(this.sessionsDir, id), { recursive: true, force: true });
    this.renamedTitles.delete(id);
  }

  async list(): Promise<SessionMeta[]> {
    let entries;
    try {
      entries = await fs.readdir(this.sessionsDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw err;
    }

    const sessions: SessionMeta[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !SESSION_ID_RE.test(entry.name)) {
        continue;
      }
      const meta = await this.get(entry.name);
      if (meta) {
        sessions.push(meta);
      }
    }

    sessions.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    return sessions;
  }
}
