import fsSync, { type FSWatcher } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { StageUpdatedEvent } from '../../shared/protocol.js';
import type { StageView, Team } from '../../shared/types.js';
import { EventLog } from '../sessions/eventLog.js';
import {
  extractCommandString,
  extractStageIdsFromOutput,
  extractUpdateOutputText,
  isValidStageId,
  refreshesStage,
  stageCommands,
  stageLinkFromPayload,
  type StageLink,
  StageTerminalOutputs,
} from './stageCommands.js';
import { finalStageKey } from './stageLifecycle.js';
import { StageReader } from './stageReader.js';

export interface StageWatcherOptions {
  stateRoot?: string;
  reader?: StageReader;
  ownershipLogPath?: string;
  pollIntervalMs?: number;
  onLink?: (sessionId: string, link: StageLink) => void;
  onUpdate: (event: StageUpdatedEvent) => void;
}

interface RunCandidate {
  startedAtMs: number;
  disabled: boolean;
}

interface ExplicitStage {
  toolCallId: string | null;
  fromOutput: boolean;
  refresh: boolean;
}

interface SessionWatch {
  id: string;
  checkoutReal: string;
  team: Team | null;
  startedAtMs: number;
  live: boolean;
  runs: Map<string, RunCandidate>;
  explicit: Map<string, ExplicitStage>;
  terminalOutputs: StageTerminalOutputs;
}

interface OwnedStage extends StageLink {
  sessionId: string;
}

interface StageWatch {
  owner: OwnedStage;
  session: SessionWatch;
  view: StageView | null;
  serialized: string | null;
  revision: string | null;
  forceRefresh: boolean;
  updating: boolean;
  suppressInitialTerminal: boolean;
  restoredTerminalKey: string | null;
}

const DEFAULT_POLL_MS = 2_000;

async function resolveRealpathSafe(target: string): Promise<string> {
  return fs.realpath(target).catch(() => path.resolve(target));
}

function checkoutRealpath(checkout: string): string {
  try {
    return fsSync.realpathSync(checkout);
  } catch {
    return path.resolve(checkout);
  }
}

async function revisionOf(file: string): Promise<string> {
  const stat = await fs.lstat(file).catch(() => null);
  return stat ? [stat.ino, stat.mtimeMs, stat.ctimeMs, stat.size].join(':') : '';
}

export class StageWatcher {
  private readonly reader: StageReader;
  private readonly ownershipLog: EventLog | null;
  private readonly sessions = new Map<string, SessionWatch>();
  private readonly ownership = new Map<string, OwnedStage>();
  private readonly watched = new Map<string, StageWatch>();
  private readonly stageCreatedAt = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private rootWatch: FSWatcher | null = null;
  private inFlight: Promise<void> | null = null;
  private pending = false;
  private closed = false;

  constructor(private readonly options: StageWatcherOptions) {
    const stateRoot = options.stateRoot ?? path.join(os.homedir(), '.local', 'state', 'ai-impl');
    this.reader = options.reader ?? new StageReader({ stateRoot, aiHome: null });
    this.ownershipLog = options.ownershipLogPath ? new EventLog(options.ownershipLogPath) : null;
  }

  async loadOwnership(existingSessionIds?: ReadonlySet<string>): Promise<void> {
    if (!this.ownershipLog) return;
    for await (const event of this.ownershipLog.read()) {
      const link = stageLinkFromPayload(event.payload);
      const sessionId = (event.payload as { sessionId?: unknown } | null)?.sessionId;
      if (!link || typeof sessionId !== 'string') continue;
      const previous = this.ownership.get(link.stageId);
      if (event.kind === 'stage.linked' && (!previous || previous.sessionId === sessionId)) {
        this.ownership.set(link.stageId, { ...link, sessionId });
      } else if (event.kind === 'stage.released' && previous?.sessionId === sessionId) {
        this.ownership.delete(link.stageId);
      }
    }
    if (!existingSessionIds) return;
    for (const owner of [...this.ownership.values()]) {
      if (!existingSessionIds.has(owner.sessionId)) this.releaseOwnership(owner);
    }
  }

  getSessionId(stageId: string): string | null {
    return this.ownership.get(stageId)?.sessionId ?? null;
  }

  getStageLinksForSession(sessionId: string): StageLink[] {
    return [...this.ownership.values()]
      .filter((owner) => owner.sessionId === sessionId)
      .map(({ stageId, toolCallId }) => ({ stageId, toolCallId }));
  }

  startSession(sessionId: string, checkout: string, team: Team | null, startedAtMs = Date.now()): void {
    if (this.closed) return;
    const session = this.session(sessionId, checkout, team);
    if (!session.live) session.runs.clear();
    session.startedAtMs = startedAtMs;
    session.live = true;
    for (const owner of this.ownership.values()) {
      if (owner.sessionId === sessionId && !this.watched.has(owner.stageId)) {
        session.explicit.set(owner.stageId, { toolCallId: null, fromOutput: true, refresh: false });
      }
    }
    this.scheduleTick();
  }

  stopSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.live = false;
    session.terminalOutputs.clear();
    this.scheduleTick();
  }

  forgetSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    for (const [stageId, watch] of this.watched) {
      if (watch.session.id === sessionId) this.watched.delete(stageId);
    }
    for (const owner of [...this.ownership.values()]) {
      if (owner.sessionId === sessionId) this.releaseOwnership(owner);
    }
    this.scheduleTick();
  }

  observeToolUpdate(sessionId: string, toolCallId: string, update: Record<string, unknown>): void {
    const session = this.sessions.get(sessionId);
    if (!session?.live || this.closed) return;
    const commands = stageCommands(extractCommandString(update.rawInput));
    if (commands.some((command) => command.action === 'run') && !session.runs.has(toolCallId)) {
      session.runs.set(toolCallId, { startedAtMs: Date.now(), disabled: false });
    }

    const terminal = session.terminalOutputs.observe(toolCallId, update, commands.length > 0);
    const ids = extractStageIdsFromOutput([extractUpdateOutputText(update), terminal?.output].join('\n'));
    if (ids.includes('none') && session.runs.has(toolCallId)) {
      session.runs.get(toolCallId)!.disabled = true;
      for (const owner of this.ownership.values()) {
        if (owner.sessionId === sessionId && owner.toolCallId === toolCallId) {
          this.setOwnership({ ...owner, toolCallId: null });
        }
      }
    }

    for (const command of commands) {
      if (command.action !== 'run' && command.stageId && (command.action === 'resume' || refreshesStage(command))) {
        this.queue(session, command.stageId, { toolCallId: null, fromOutput: false, refresh: true });
      }
    }
    for (const id of ids) {
      if (id === 'none') continue;
      const candidate = session.runs.get(toolCallId);
      this.queue(session, id, { toolCallId: candidate && !candidate.disabled ? toolCallId : null, fromOutput: true, refresh: true });
    }
    if (commands.length || ids.length) this.scheduleTick();
  }

  async restoreStage(
    sessionId: string,
    checkout: string,
    team: Team | null,
    link: StageLink,
    fromOutput = true,
    startedAtMs = 0,
  ): Promise<StageView | null> {
    if (this.closed || !isValidStageId(link.stageId)) return null;
    const existingOwner = this.ownership.get(link.stageId);
    if (existingOwner && existingOwner.sessionId !== sessionId) return null;

    const session = this.session(sessionId, checkout, team);
    const repo = await this.stageRepo(link.stageId);
    if (!repo || repo !== session.checkoutReal || this.closed || this.sessions.get(sessionId) !== session) return null;
    if (!existingOwner && !fromOutput && this.liveAt(repo).length > 1) return null;

    const watch = this.claim(session, link.stageId, link.toolCallId, !session.live || startedAtMs < session.startedAtMs);
    if (!watch) return null;
    this.scheduleTick();
    const view = await this.reader.read(link.stageId, team);
    return view;
  }

  async readForSession(sessionId: string, checkout: string, team: Team, stageId: string): Promise<StageView | null> {
    if (this.closed || this.getSessionId(stageId) !== sessionId) return null;
    const [repo, realCheckout] = await Promise.all([this.stageRepo(stageId), resolveRealpathSafe(checkout)]);
    const owner = this.ownership.get(stageId);
    if (this.closed || repo !== realCheckout || owner?.sessionId !== sessionId) return null;
    if (!this.watched.has(stageId)) {
      this.claim(this.session(sessionId, checkout, team), stageId, owner.toolCallId, true);
      this.scheduleTick();
    }
    return this.reader.read(stageId, team);
  }

  refreshStage(sessionId: string, stageId: string): void {
    const watch = this.watched.get(stageId);
    if (watch?.owner.sessionId !== sessionId) return;
    watch.forceRefresh = true;
    watch.suppressInitialTerminal = false;
    this.scheduleTick();
  }

  close(): void {
    this.closed = true;
    this.stopRootWatch();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private session(id: string, checkout: string, team: Team | null): SessionWatch {
    const existing = this.sessions.get(id);
    if (existing) return existing;
    const session: SessionWatch = {
      id, checkoutReal: checkoutRealpath(checkout), team, startedAtMs: 0, live: false,
      runs: new Map(), explicit: new Map(), terminalOutputs: new StageTerminalOutputs(),
    };
    this.sessions.set(id, session);
    return session;
  }

  private queue(session: SessionWatch, stageId: string, explicit: ExplicitStage): void {
    const pending = session.explicit.get(stageId);
    session.explicit.set(stageId, {
      toolCallId: explicit.toolCallId ?? pending?.toolCallId ?? null,
      fromOutput: explicit.fromOutput || pending?.fromOutput === true,
      refresh: explicit.refresh || pending?.refresh === true,
    });
  }

  private setOwnership(owner: OwnedStage): void {
    this.ownershipLog?.append({ dir: 'app', kind: 'stage.linked', payload: owner });
    this.ownership.set(owner.stageId, owner);
    const watch = this.watched.get(owner.stageId);
    if (watch) watch.owner = owner;
    try {
      this.options.onLink?.(owner.sessionId, { stageId: owner.stageId, toolCallId: owner.toolCallId });
    } catch {}
  }

  private releaseOwnership(owner: OwnedStage): void {
    this.ownershipLog?.append({ dir: 'app', kind: 'stage.released', payload: owner });
    this.ownership.delete(owner.stageId);
  }

  private claim(session: SessionWatch, stageId: string, candidate: string | null, restored: boolean): StageWatch | null {
    const existing = this.ownership.get(stageId);
    if (existing && existing.sessionId !== session.id) return null;
    if (!existing || (!existing.toolCallId && candidate)) {
      if (candidate) {
        for (const owner of this.ownership.values()) {
          if (owner.sessionId === session.id && owner.toolCallId === candidate && owner.stageId !== stageId) {
            this.setOwnership({ ...owner, toolCallId: null });
          }
        }
      }
      this.setOwnership({ stageId, sessionId: session.id, toolCallId: candidate });
    }
    const current = this.watched.get(stageId);
    if (current) return current;
    const watch: StageWatch = {
      owner: this.ownership.get(stageId)!, session, view: null, serialized: null,
      revision: null, forceRefresh: false, updating: false,
      suppressInitialTerminal: restored || Boolean(existing),
      restoredTerminalKey: null,
    };
    this.watched.set(stageId, watch);
    return watch;
  }

  private pickRunCandidate(session: SessionWatch, createdAt: number): string | null {
    const attached = new Set(this.getStageLinksForSession(session.id).map((link) => link.toolCallId));
    const candidates = [...session.runs].filter(([id, run]) =>
      !run.disabled && run.startedAtMs <= createdAt && !attached.has(id),
    );
    return candidates.length === 1 ? candidates[0]![0] : null;
  }

  private startRootWatch(): void {
    if (this.rootWatch) return;
    try {
      const watch = fsSync.watch(this.reader.stateRoot, () => this.scheduleTick());
      watch.on('error', () => this.stopRootWatch());
      watch.unref();
      this.rootWatch = watch;
    } catch {}
  }

  private stopRootWatch(): void {
    this.rootWatch?.close();
    this.rootWatch = null;
  }

  private scheduleTick(): void {
    if (this.closed) return;
    if (this.inFlight) {
      this.pending = true;
      return;
    }
    this.inFlight = this.tick().catch(() => {}).finally(() => {
      this.inFlight = null;
      if (this.closed) return;
      const live = [...this.sessions.values()].some((session) => session.live);
      if (!live) this.stopRootWatch();
      const needsPolling = live || [...this.watched.values()].some((watch) => !watch.view || watch.view.status === 'running');
      if (needsPolling && !this.timer) {
        this.timer = setInterval(() => this.scheduleTick(), this.options.pollIntervalMs ?? DEFAULT_POLL_MS);
        this.timer.unref();
      } else if (!needsPolling && this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
      if (this.pending) {
        this.pending = false;
        this.scheduleTick();
      }
    });
  }

  private async stageRepo(stageId: string): Promise<string | null> {
    const repo = await this.reader.readRepo(stageId);
    return repo ? resolveRealpathSafe(repo) : null;
  }

  private liveAt(repo: string): SessionWatch[] {
    return [...this.sessions.values()].filter((session) => session.live && session.checkoutReal === repo);
  }

  private async tick(): Promise<void> {
    const sessions = [...this.sessions.values()];
    for (const session of sessions) {
      for (const [stageId, explicit] of [...session.explicit]) {
        session.explicit.delete(stageId);
        const owner = this.ownership.get(stageId);
        if (owner && owner.sessionId !== session.id) continue;
        const repo = await this.stageRepo(stageId);
        if (!repo && session.live && !session.explicit.has(stageId)) session.explicit.set(stageId, explicit);
        if (!repo || repo !== session.checkoutReal || this.closed || this.sessions.get(session.id) !== session) continue;
        const birth = this.stageCreatedAt.get(stageId) ?? await this.createdAt(stageId);
        if (this.closed || this.sessions.get(session.id) !== session) continue;
        if (!owner && !explicit.fromOutput && this.liveAt(repo).length !== 1) continue;
        const direct = explicit.toolCallId && !session.runs.get(explicit.toolCallId)?.disabled ? explicit.toolCallId : null;
        const origin = direct ?? (explicit.fromOutput && birth !== null ? this.pickRunCandidate(session, birth) : null);
        const watch = this.claim(session, stageId, origin, !explicit.refresh || (birth !== null && birth < session.startedAtMs));
        if (watch && explicit.refresh) watch.forceRefresh = true;
      }
    }

    const live = sessions.filter((session) => session.live);
    if (live.length && !this.closed) {
      this.startRootWatch();
      const entries = await fs.readdir(this.reader.stateRoot, { withFileTypes: true }).catch(() => []);
      const oldestStart = Math.min(...live.map((session) => session.startedAtMs));
      for (const entry of entries) {
        const stageId = entry.name;
        if (!entry.isDirectory() || !isValidStageId(stageId) || this.ownership.has(stageId)) continue;
        const birth = this.stageCreatedAt.get(stageId) ?? await this.createdAt(stageId);
        if (birth === null || birth < oldestStart) continue;
        const repo = await this.stageRepo(stageId);
        if (!repo) continue;
        const owners = this.liveAt(repo);
        const session = owners.length === 1 ? owners[0] : null;
        if (session && birth >= session.startedAtMs && !this.closed &&
          ![...this.sessions.values()].some((candidate) => candidate.explicit.has(stageId))) {
          this.claim(session, stageId, this.pickRunCandidate(session, birth), false);
        }
      }
    }

    for (const watch of this.watched.values()) {
      if (watch.updating) continue;
      watch.updating = true;
      void this.update(watch).catch(() => {}).finally(() => {
        watch.updating = false;
        if (watch.forceRefresh) this.scheduleTick();
      });
    }
  }

  private async createdAt(stageId: string): Promise<number | null> {
    const stat = await fs.lstat(path.join(this.reader.stateRoot, stageId)).catch(() => null);
    if (!stat?.isDirectory()) return null;
    const time = stat.birthtimeMs > 0 ? Math.min(stat.birthtimeMs, stat.mtimeMs) : stat.mtimeMs;
    this.stageCreatedAt.set(stageId, time);
    return time;
  }

  private async update(watch: StageWatch): Promise<void> {
    const forceRefresh = watch.forceRefresh;
    watch.forceRefresh = false;
    if (this.closed || (!watch.session.live && watch.view && watch.view.status !== 'running' && !forceRefresh)) return;
    const { stageId } = watch.owner;
    const stageDir = path.join(this.reader.stateRoot, stageId);
    const lastRound = watch.view?.rounds.at(-1)?.n;
    const roundDir = lastRound ? path.join(stageDir, `round-${lastRound}`) : null;
    const files = [stageDir, ...['summary.json', 'picks', 'allow'].map((file) => path.join(stageDir, file))];
    if (roundDir) files.push(roundDir, ...['summary.json', 'disposition', 'resolved', 'journal', 'subscription.json'].map((file) => path.join(roundDir, file)));
    const revision = (await Promise.all(files.map(revisionOf))).join('/');
    if (!forceRefresh && watch.view && watch.view.status !== 'running' && revision === watch.revision) return;

    const view = await this.reader.read(stageId, watch.session.team);
    if (this.closed || this.watched.get(stageId) !== watch) return;
    if (!view) {
      this.watched.delete(stageId);
      return;
    }
    watch.revision = lastRound === view.rounds.at(-1)?.n ? revision : null;
    const serialized = JSON.stringify(view);
    const terminalKey = finalStageKey(view);
    const initialTerminal = watch.suppressInitialTerminal && !watch.view && terminalKey !== null;
    if (initialTerminal) watch.restoredTerminalKey = terminalKey;
    watch.view = view;
    if (serialized !== watch.serialized) {
      watch.serialized = serialized;
      if (!initialTerminal) {
        this.options.onUpdate({
          type: 'stage.updated',
          sessionId: watch.owner.sessionId,
          stageId,
          ...(watch.owner.toolCallId ? { toolCallId: watch.owner.toolCallId } : {}),
          ...(terminalKey !== null && terminalKey === watch.restoredTerminalKey ? { historical: true } : {}),
          stage: view,
        });
      }
    }
  }
}
