import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { acpModeId, modeFromAcpId, type Catalog } from '../../shared/catalog.js';
import { resolveImplementerRoutes, supportsImplementerRouteCli } from '../../shared/implementerRoutes.js';
import type { ServerEvent, WorktreeMergePreview } from '../../shared/protocol.js';
import { MAX_SESSION_TITLE_LENGTH, normalizeSessionTitle } from '../../shared/sessionTitle.js';
import { defaultSubscriptionFor, resolveCoordinatorSubscription } from '../../shared/subscriptions.js';
import { assertActiveTeam } from '../../shared/types.js';
import {
  isCoordinatorMode,
  type Activity,
  type PlanView,
  type StageView,
  type SubagentRun,
  type AttachmentRef,
  type CheckoutChoice,
  type CoordinatorBackend,
  type CoordinatorMode,
  type LoggedEvent,
  type PromptAttachmentInput,
  type SessionMeta,
  type SessionStatus,
  type Subscription,
  type Team,
  type WorktreeStatus,
} from '../../shared/types.js';
import type { ContentBlock } from '@agentclientprotocol/sdk';
import { configureCoordinatorSession } from '../acp/sessionConfiguration.js';
import { preflight, preflightFailureMessage } from '../acp/preflight.js';
import { AcpClient, type ClientHandlers, type ExitInfo, type PermissionAnswer, type StartOptions } from '../acp/acpClient.js';
import { buildLaunch } from '../acp/launchers.js';
import { createActivityProjection, createStageReferenceProjection } from '../activity/activity.js';
import { loadCatalog } from '../catalog/catalog.js';
import { loginPath } from '../env/loginPath.js';
import {
  assertWorktreeRemovable,
  canonicalizePath,
  createPreparedWorktree,
  inspectWorktree,
  listTakenWorktreeSlugs,
  mergeWorktree as gitMergeWorktree,
  prepareCheckout,
  previewWorktreeMerge,
  removeWorktree as gitRemoveWorktree,
  rollbackCreatedWorktree,
  slugify,
  type CreatedWorktree,
  type MergeWorktreeResult,
  type WorktreeMergeRefs,
} from '../git/checkouts.js';
import type { PlanWatcher } from '../impl/planReader.js';
import { stageLinkFromPayload } from '../impl/stageCommands.js';
import type { StageWatcher } from '../impl/stageWatcher.js';
import { PermissionBroker, type SessionContext } from '../permissions/broker.js';
import { readRoots } from '../repos/roots.js';
import { defaultSettings, type Settings, type SettingsStore } from '../settings/settingsStore.js';
import { buildChildEnv } from '../subscriptions/childEnv.js';
import { runPreLaunchCommand } from '../subscriptions/preLaunch.js';
import {
  buildPromptBlocks,
  prepareAttachments,
  removeCheckoutAttachments,
  sanitizePromptMessage,
  validateAttachments,
} from './attachments.js';
import { EventLog, type EventWindow } from './eventLog.js';
import { roleText } from './roleText.js';
import type { SessionStore } from './sessionStore.js';

const MAX_CACHED_HISTORIES = 32;
const execFileAsync = promisify(execFile);
const IMPL_CAPABILITIES_TIMEOUT_MS = 5_000;

interface CachedActivity {
  seq: number;
  stageViews: StageView[];
  subagentsAndTeam: string;
  plan: PlanView | null;
  value: Activity;
}

interface SessionHistory {
  log: EventLog;
  activity: ReturnType<typeof createActivityProjection>;
  references: ReturnType<typeof createStageReferenceProjection>;
  stageLinks: Map<string, string | null>;
  cachedActivity?: CachedActivity;
}

export interface CreateSessionInput {
  repo: string;
  choice: CheckoutChoice;
  team: Team;
  prompt: string;
  attachments?: PromptAttachmentInput[];
}

export type PermissionHandler = (sessionId: string, req: unknown) => Promise<PermissionAnswer>;

export interface SessionManagerOptions {
  store: SessionStore;
  aiHome: string | null;
  getPath?: () => Promise<string>;
  getRoots?: () => Promise<string[]>;
  baseEnv?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv);
  getSubscriptions: () => Promise<Subscription[]>;
  onEvent?: (event: ServerEvent) => void;
  onPermission?: PermissionHandler;
  settingsStore?: SettingsStore;
  permissionBroker?: PermissionBroker;
  stageWatcher?: StageWatcher;
  planWatcher?: PlanWatcher;
  agentStartupTimeoutMs?: number;
  prepareAttachments?: typeof prepareAttachments;
}

type CheckoutOwner = Pick<SessionMeta, 'id' | 'title'>;

interface ActiveSession {
  meta: SessionMeta;
  checkoutKey: string;
  checkoutOwner: CheckoutOwner;
  log: EventLog;
  client: AcpClient | null;
  catalog: Catalog | null;
  starting: boolean;
  replayingLoad: boolean;
  closing: boolean;
  exited: boolean;
  exitPromise: Promise<void>;
  resolveExit: () => void;
  inFlightPrompts: number;
  pendingTurns: Set<Promise<void>>;
  closeController: AbortController;
  pendingPromptAttachments: Array<AttachmentRef[]>;
}

const CRASH_GRACE_MS = 50;
const LIVE_STATUSES = new Set<SessionStatus>(['starting', 'running', 'waiting']);
const PROMPT_PREVIEW_LENGTH = 240;

// Collapse whitespace runs to a single space for display titles.
const WHITESPACE_RE = /\s+/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function initialTitle(prompt: string): string {
  return prompt.trim().replace(WHITESPACE_RE, ' ').slice(0, 60);
}

function classifyAcpKind(message: unknown): string {
  if (isRecord(message)) {
    if (typeof message.method === 'string' && message.method) {
      return message.method;
    }
    if ('error' in message) {
      return 'rpc.error';
    }
    if ('result' in message) {
      return 'rpc.result';
    }
  }
  return 'rpc.message';
}

function isSessionUpdateMessage(message: unknown): boolean {
  return isRecord(message) && message.method === 'session/update';
}

function withSubscriptionId(team: Team, subscriptionId: string): Team {
  return { ...team, coordinator: { ...team.coordinator, subscriptionId } };
}

function findSubscriptionForCreate(subs: Subscription[], coordinator: Team['coordinator']): Subscription {
  if (coordinator.subscriptionId === undefined) {
    const fallback = defaultSubscriptionFor(subs, coordinator.backend);
    if (!fallback) {
      throw new Error(`No enabled ${coordinator.backend} subscription. Add one in Settings.`);
    }
    return fallback;
  }
  const sub = subs.find((s) => s.id === coordinator.subscriptionId);
  if (!sub) {
    throw new Error(`Subscription not found: ${coordinator.subscriptionId}`);
  }
  return sub;
}

function assertSubscriptionMatchesBackend(sub: Subscription, backend: CoordinatorBackend): void {
  if (sub.backend !== backend) {
    throw new Error(`Subscription "${sub.name}" is not a ${backend} subscription`);
  }
}

function resolveSubscriptionForCreate(subs: Subscription[], coordinator: Team['coordinator']): Subscription {
  const sub = findSubscriptionForCreate(subs, coordinator);
  if (!sub.enabled) {
    throw new Error(`Subscription "${sub.name}" is disabled`);
  }
  assertSubscriptionMatchesBackend(sub, coordinator.backend);
  if (sub.models !== null && !sub.models.includes(coordinator.model)) {
    throw new Error(`Model "${coordinator.model}" is not enabled for ${sub.name}`);
  }
  return sub;
}

function resolveSubscriptionForOpen(subs: Subscription[], coordinator: Team['coordinator']): Subscription {
  const sub = resolveCoordinatorSubscription(subs, coordinator);
  if (!sub) {
    throw new Error(
      coordinator.subscriptionId === undefined
        ? `No subscription with id "${coordinator.backend}". Add it back in Settings to reopen this session.`
        : `Subscription "${coordinator.subscriptionId}" was deleted. This session cannot reopen.`,
    );
  }
  assertSubscriptionMatchesBackend(sub, coordinator.backend);
  return sub;
}

function hasNamedImplementers(team: Team): boolean {
  return team.implementers.some((implementer) => implementer.subscriptionId !== undefined);
}

async function requireNamedImplementerCli(aiHome: string, resolvedPath: string, baseEnv: NodeJS.ProcessEnv): Promise<void> {
  const supported = await execFileAsync(path.resolve(aiHome, 'bin', 'impl'), ['capabilities', '--json'], {
    env: { ...baseEnv, PATH: resolvedPath },
    cwd: aiHome,
    shell: false,
    timeout: IMPL_CAPABILITIES_TIMEOUT_MS,
    maxBuffer: 64 * 1024,
  }).then(({ stdout }) => supportsImplementerRouteCli({ code: 0, stdout }), () => false);
  if (!supported) {
    throw new Error('Update the ai-orchestrator CLI to use named implementer subscriptions.');
  }
}

function preLaunchKey(sub: Subscription, command: string): string {
  return JSON.stringify([sub.id, command, sub.configDir, sub.env]);
}

function cloneSubscription(sub: Subscription): Subscription {
  return { ...sub, env: { ...sub.env }, models: sub.models ? [...sub.models] : null };
}

function mergeSettingsEntries<T>(current: Record<string, T>, patch: Record<string, unknown>): Record<string, T> {
  const entries = new Map(Object.entries(current));
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      entries.delete(key);
    } else {
      entries.set(key, value as T);
    }
  }
  return Object.fromEntries(entries);
}

function cloneSettings(s: Settings): Settings {
  return {
    ...s,
    permissionRules: [...s.permissionRules],
    subscriptions: s.subscriptions.map(cloneSubscription),
    lastTeamByRepo: { ...s.lastTeamByRepo },
    sessionProfiles: structuredClone(s.sessionProfiles),
    sessionActionPrefs: {
      ...(s.sessionActionPrefs.markDone ? { markDone: { ...s.sessionActionPrefs.markDone } } : {}),
      ...(s.sessionActionPrefs.delete ? { delete: { ...s.sessionActionPrefs.delete } } : {}),
    },
    doneGroupFolded: { ...s.doneGroupFolded },
    notifications: {
      ...s.notifications,
      events: { ...s.notifications.events },
    },
  };
}

function createMemorySettingsStore(): SettingsStore {
  let state: Settings = defaultSettings();
  return {
    async read() {
      return cloneSettings(state);
    },
    corruptBackupPath() {
      return null;
    },
    async write(next) {
      state = cloneSettings(next);
      return cloneSettings(state);
    },
    async update(patch) {
      if (isRecord(patch)) {
        const nextPatch = { ...(patch as Partial<Settings>) };
        if (Object.hasOwn(patch, 'notifications')) {
          if (isRecord(patch.notifications)) {
            const notifPatch = patch.notifications;
            const nextEvents = isRecord(notifPatch.events)
              ? { ...state.notifications.events, ...(notifPatch.events as Partial<Settings['notifications']['events']>) }
              : { ...state.notifications.events };
            nextPatch.notifications = {
              ...state.notifications,
              ...(notifPatch as Partial<Settings['notifications']>),
              events: nextEvents,
            };
          } else {
            delete nextPatch.notifications;
          }
        }
        if (Object.hasOwn(patch, 'lastTeamByRepo')) {
          if (isRecord(patch.lastTeamByRepo)) {
            nextPatch.lastTeamByRepo = mergeSettingsEntries(state.lastTeamByRepo, patch.lastTeamByRepo);
          } else {
            delete nextPatch.lastTeamByRepo;
          }
        }
        if (Object.hasOwn(patch, 'sessionProfiles')) {
          if (isRecord(patch.sessionProfiles)) {
            nextPatch.sessionProfiles = mergeSettingsEntries(state.sessionProfiles, patch.sessionProfiles);
          } else {
            delete nextPatch.sessionProfiles;
          }
        }
        state = cloneSettings({ ...state, ...nextPatch });
      }
      return cloneSettings(state);
    },
  };
}

function resolveModelConfigValue(catalog: Catalog | null, backend: CoordinatorBackend, model: string): string {
  if (!catalog) {
    return model;
  }
  const coord = catalog.coordinators[backend];
  const byAlias = coord.models.find((m) => m.alias === model);
  if (byAlias) {
    return backend === 'claude' ? byAlias.alias : byAlias.id;
  }
  const byId = coord.models.find((m) => m.id === model);
  if (byId) {
    return backend === 'claude' ? byId.alias : byId.id;
  }
  if (backend === 'claude') {
    const implById = catalog.implementers.claude.models.find((m) => m.id === model);
    if (implById) {
      return implById.alias;
    }
  }
  return model;
}

function homeDirOf(baseEnv: NodeJS.ProcessEnv): string {
  return baseEnv.HOME || os.homedir();
}

function assertStillOpening(active: ActiveSession): void {
  if (active.closing) {
    throw new Error('Session was closed while opening');
  }
}

function promptNotSentError(active: ActiveSession): Error {
  return new Error(`Session "${active.meta.title}" stopped before the prompt was sent`);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

function createActiveSession(meta: SessionMeta, log: EventLog, checkoutOwner: CheckoutOwner, checkoutKey: string): ActiveSession {
  let resolveExit!: () => void;
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  return {
    meta,
    checkoutKey,
    checkoutOwner,
    log,
    client: null,
    catalog: null,
    starting: true,
    replayingLoad: false,
    closing: false,
    exited: false,
    exitPromise,
    resolveExit,
    inFlightPrompts: 0,
    pendingTurns: new Set(),
    closeController: new AbortController(),
    pendingPromptAttachments: [],
  };
}

export class SessionManager {
  private readonly store: SessionStore;
  private readonly aiHome: string | null;
  private readonly getPathFn: () => Promise<string>;
  private readonly getRootsFn: () => Promise<string[]>;
  private readonly baseEnvOption: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv) | undefined;
  private readonly getSubscriptionsFn: () => Promise<Subscription[]>;
  private readonly onPermissionHandler: PermissionHandler | undefined;
  private readonly permissionBroker: PermissionBroker;
  private readonly stageWatcher: StageWatcher | undefined;
  private readonly planWatcher: PlanWatcher | undefined;
  private readonly prepareAttachmentsFn: typeof prepareAttachments;
  private readonly listeners = new Set<(event: ServerEvent) => void>();
  private readonly active = new Map<string, ActiveSession>();
  private readonly checkoutClaims = new Map<string, { owner: CheckoutOwner; count: number }>();
  private readonly opening = new Map<string, Promise<SessionMeta>>();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly creating = new Set<Promise<SessionMeta>>();
  private readonly histories = new Map<string, SessionHistory>();
  private readonly replayEpoch = crypto.randomUUID();
  private readonly openingHistories = new Map<string, Promise<SessionHistory>>();
  private readonly historyLookups = new Map<string, Promise<SessionHistory | null>>();
  private historyPruneTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly deleting = new Set<string>();
  private readonly discarding = new Set<string>();
  private readonly worktreeOps = new Set<string>();
  private readonly mergingRepos = new Set<string>();
  private readonly mergePreviews = new Map<string, { id: string; refs: WorktreeMergeRefs | null }>();
  private createQueue: Promise<void> = Promise.resolve();
  private readonly preLaunchRuns = new Map<string, Promise<void>>();
  private shuttingDown = false;
  private readonly agentStartupTimeoutMs: number | undefined;

  constructor(opts: SessionManagerOptions) {
    this.store = opts.store;
    this.aiHome = opts.aiHome;
    this.getPathFn = opts.getPath ?? loginPath;
    this.getRootsFn = opts.getRoots ?? (() => readRoots(process.env.AI_ORCHESTRATOR_ROOTS_FILE));
    this.baseEnvOption = opts.baseEnv;
    this.getSubscriptionsFn = opts.getSubscriptions;
    this.onPermissionHandler = opts.onPermission;
    this.stageWatcher = opts.stageWatcher;
    this.planWatcher = opts.planWatcher;
    this.prepareAttachmentsFn = opts.prepareAttachments ?? prepareAttachments;
    this.agentStartupTimeoutMs = opts.agentStartupTimeoutMs;
    if (opts.onEvent) {
      this.listeners.add(opts.onEvent);
    }
    this.permissionBroker =
      opts.permissionBroker ??
      new PermissionBroker({
        settingsStore: opts.settingsStore ?? createMemorySettingsStore(),
        getSessionContext: (sessionId) => this.getSessionContext(sessionId),
        logAppEvent: (sessionId, kind, payload) => this.recordExternalEvent(sessionId, kind, payload),
        onStatusChange: (sessionId, status) => this.handlePermissionStatus(sessionId, status),
        onEvent: (event) => this.emitExternalEvent(event),
      });
  }

  getSessionContext(sessionId: string): SessionContext | null {
    const active = this.active.get(sessionId);
    if (!active) {
      return null;
    }
    return {
      repo: active.meta.repo,
      checkoutPath: active.meta.checkout.path,
    };
  }

  private async logAppEvent(sessionId: string, kind: string, payload: Record<string, unknown>): Promise<void> {
    if (this.discarding.has(sessionId)) return;
    const history = this.histories.get(sessionId) ?? await this.lookupHistory(sessionId);
    if (!history || this.discarding.has(sessionId)) return;
    const event = history.log.append({ dir: 'app', kind, payload });
    this.emit({ type: 'session.event', sessionId, event });
  }

  async handlePermissionStatus(sessionId: string, status: 'waiting' | 'running'): Promise<void> {
    const active = this.active.get(sessionId);
    if (!active || active.closing || active.exited) {
      return;
    }
    if (status === 'waiting') {
      await this.setStatus(active, 'waiting');
      return;
    }
    if (active.inFlightPrompts > 0 && !this.permissionBroker.hasPending(sessionId)) {
      await this.setStatus(active, 'running');
    }
  }

  emitExternalEvent(event: ServerEvent): void {
    this.emit(event);
  }

  subscribe(listener: (event: ServerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async getSessionSubscriptionId(sessionId: string): Promise<string | null> {
    const meta = await this.store.get(sessionId);
    if (!meta) {
      return null;
    }
    const subs = await this.getSubscriptionsFn();
    return resolveCoordinatorSubscription(subs, meta.team.coordinator)?.id ?? null;
  }

  recordExternalEvent(id: string, kind: string, payload: Record<string, unknown>): void {
    void this.logAppEvent(id, kind, payload).catch((error: unknown) => this.reportSaveError(id, 'event log', error));
  }

  async readEvents(id: string, after?: number): Promise<LoggedEvent[] | null> {
    const history = await this.getStoredHistory(id);
    if (!history) return null;
    const events: LoggedEvent[] = [];
    for await (const event of history.log.read(after)) events.push(event);
    return events;
  }

  async readEventPage(id: string, window: EventWindow) {
    const history = await this.getStoredHistory(id);
    return history ? { ...await history.log.page(window), epoch: this.replayEpoch } : null;
  }

  async getStageReferences(id: string) {
    return (await this.getStoredHistory(id))?.references.snapshot() ?? [];
  }

  async readActivity(id: string, stages: StageView[], subagents: SubagentRun[], team: Team, plan: PlanView | null) {
    const history = await this.getStoredHistory(id);
    if (!history) return null;
    const seq = history.log.latestSeq;
    const subagentsAndTeam = JSON.stringify([subagents, team]);
    const previous = history.cachedActivity;
    if (
      previous?.seq === seq && previous.plan === plan && previous.subagentsAndTeam === subagentsAndTeam &&
      stages.length === previous.stageViews.length && stages.every((stage, index) => stage === previous.stageViews[index])
    ) return previous.value;

    const value = history.activity.snapshot(stages, subagents, team, plan, history.references.snapshot());
    history.cachedActivity = { seq, stageViews: stages, subagentsAndTeam, plan, value };
    return value;
  }

  private async getStoredHistory(id: string): Promise<SessionHistory | null> {
    if (this.shuttingDown || this.deleting.has(id)) return null;
    const history = await this.lookupHistory(id);
    if (!history || this.shuttingDown || this.deleting.has(id)) return null;
    for (const link of this.stageWatcher?.getStageLinksForSession(id) ?? []) {
      if (history.stageLinks.get(link.stageId) !== link.toolCallId) {
        await this.logAppEvent(id, 'stage.linked', { ...link });
      }
    }
    return history;
  }

  async create(input: CreateSessionInput, requestId?: string): Promise<SessionMeta> {
    this.assertRunning();
    const operation = this.createSession(input, requestId);
    this.creating.add(operation);
    try {
      return await operation;
    } finally {
      this.creating.delete(operation);
    }
  }

  private async createSession(input: CreateSessionInput, requestId?: string): Promise<SessionMeta> {
    const aiHome = this.requireAiHome();
    if (!input.prompt.trim() && !(input.attachments && input.attachments.length > 0)) {
      throw new Error('Prompt is required');
    }
    await validateAttachments(input.attachments ?? []);
    const titleSeed = input.prompt.trim() || input.attachments?.[0]?.name || 'Session';
    const checkoutOwner: CheckoutOwner = { id: crypto.randomUUID(), title: initialTitle(titleSeed) };
    const id = checkoutOwner.id;
    const prompt = input.prompt.trim().replace(WHITESPACE_RE, ' ');
    const promptPreview = prompt.length > PROMPT_PREVIEW_LENGTH ? `${prompt.slice(0, PROMPT_PREVIEW_LENGTH - 1).trimEnd()}…` : prompt;

    let releaseStartup: (() => void) | undefined;
    const { active, checkout, resolvedPath, baseEnv, subscription, team } = await this.enqueueCreate(async () => {
      this.assertRunning();
      assertActiveTeam(input.team);
      const subscriptions = await this.getSubscriptionsFn();
      const nextSubscription = resolveSubscriptionForCreate(subscriptions, input.team.coordinator);
      const nextTeam = withSubscriptionId(input.team, nextSubscription.id);
      const nextPath = await this.getPathFn();
      const nextBaseEnv = this.resolveBaseEnv();
      if (hasNamedImplementers(nextTeam)) {
        resolveImplementerRoutes(nextTeam.implementers, subscriptions);
        await requireNamedImplementerCli(aiHome, nextPath, nextBaseEnv);
      }
      const gitEnv: NodeJS.ProcessEnv = { ...nextBaseEnv, PATH: nextPath };
      const roots = await this.getRootsFn();
      this.assertRunning();

      let resolvedChoice: { kind: 'current' } | { kind: 'worktree'; slug: string };
      if (input.choice.kind === 'current') {
        resolvedChoice = { kind: 'current' };
      } else {
        const customSlug = input.choice.slug?.trim();
        if (customSlug) {
          resolvedChoice = { kind: 'worktree', slug: customSlug };
        } else {
          const taken = await listTakenWorktreeSlugs(input.repo, gitEnv);
          resolvedChoice = { kind: 'worktree', slug: slugify(titleSeed, taken) };
        }
      }

      const checkoutPlan = await prepareCheckout({
        repo: input.repo,
        choice: resolvedChoice,
        roots,
        liveSessions: this.liveSessions(),
        env: gitEnv,
      });

      this.assertRunning();
      releaseStartup = this.claimCheckout(checkoutPlan.path, checkoutOwner);
      await this.runPreLaunch(nextSubscription, nextPath, nextBaseEnv);
      this.assertRunning();
      if (nextTeam.coordinator.backend === 'codex') {
        const ready = await preflight({ ...nextSubscription, backend: 'codex' }, { getPath: async () => nextPath, baseEnv: nextBaseEnv });
        if (!ready.ok) throw new Error(preflightFailureMessage(ready));
      }

      this.assertRunning();
      const createdWorktree = checkoutPlan.kind === 'worktree' ? await createPreparedWorktree(checkoutPlan, gitEnv) : null;
      const resolvedCheckout = createdWorktree?.checkout ?? checkoutPlan;
      const now = new Date().toISOString();
      const canonicalRepo = resolvedCheckout.kind === 'worktree' ? resolvedCheckout.repo : resolvedCheckout.path;
      const meta: SessionMeta = {
        id,
        title: checkoutOwner.title,
        ...(promptPreview ? { promptPreview } : {}),
        repo: canonicalRepo,
        checkout: resolvedCheckout,
        team: nextTeam,
        mode: nextTeam.coordinator.mode,
        acpSessionId: null,
        status: 'starting',
        createdAt: now,
        updatedAt: now,
        doneAt: null,
      };

      let log: EventLog;
      try {
        this.assertRunning();
        ({ log } = await this.getHistory(id));
        await this.store.put(meta);
      } catch (err) {
        this.histories.delete(id);
        if (createdWorktree) {
          await this.handleFailedWorktreeStartup(meta, createdWorktree, gitEnv, err);
        }
        throw err;
      }
      const startEvent = log.append({ dir: 'app', kind: 'status', payload: { status: 'starting' } });
      this.emit({ type: 'session.event', sessionId: id, event: startEvent });
      this.emit({
        type: 'session.updated',
        session: meta,
        ...(requestId !== undefined ? { requestId } : {}),
      });

      const nextActive = createActiveSession(meta, log, checkoutOwner, resolvedCheckout.path);
      this.active.set(id, nextActive);
      this.stageWatcher?.startSession(id, resolvedCheckout.path, nextTeam, Date.parse(now));
      return {
        active: nextActive,
        checkout: resolvedCheckout,
        resolvedPath: nextPath,
        baseEnv: nextBaseEnv,
        subscription: nextSubscription,
        team: nextTeam,
      };
    }).catch((err: unknown) => {
      releaseStartup?.();
      throw err;
    });

    try {
      this.assertStillStarting(active);
      const catalog = await this.getCatalog(aiHome);
      active.catalog = catalog;
      this.assertStillStarting(active);

      const systemPrompt =
        team.coordinator.backend === 'codex'
          ? await roleText(team, subscription, aiHome, { path: resolvedPath, baseEnv })
          : undefined;
      this.assertStillStarting(active);

      const launchSpec = buildLaunch({
        team,
        checkout,
        aiHome,
        subscription,
        homeDir: homeDirOf(baseEnv),
        path: resolvedPath,
        baseEnv,
        planPath: this.store.planPath(id),
      });

      const client = await AcpClient.start(launchSpec, this.makeHandlers(active), this.clientStartOptions(active));
      this.assertStillStarting(active);

      const created = await client.newSession({
        cwd: checkout.path,
        ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      });

      this.assertStillStarting(active);
      active.meta = {
        ...active.meta,
        acpSessionId: created.sessionId,
        updatedAt: new Date().toISOString(),
      };
      await this.store.put(active.meta);

      const modelValue = resolveModelConfigValue(catalog, team.coordinator.backend, team.coordinator.model);
      const initialModeId = this.resolveAcpModeId(catalog, team.coordinator.backend, team.coordinator.mode);
      await configureCoordinatorSession(client, created, team.coordinator.backend, modelValue, team.coordinator.effort, initialModeId);

      if (active.exited) {
        throw new Error('Agent process exited during startup');
      }
      this.assertStillStarting(active);

      active.starting = false;
      this.planWatcher?.watch(id, this.store.planPath(id));
      await this.setStatus(active, 'running');
      if (!active.exited && !active.closing) {
        const releaseTurn = this.claimCheckout(active.checkoutKey, checkoutOwner);
        void this.executePromptTurn(active, input.prompt, releaseTurn, input.attachments, requestId)
          .finally(releaseTurn)
          .catch((err: unknown) => this.reportFirstPromptFailure(active, err, requestId));
      } else {
        this.reportFirstPromptFailure(active, promptNotSentError(active), requestId);
      }
      return active.meta;
    } catch (err) {
      const closedWhileStarting = active.closing || this.shuttingDown;
      active.closing = true;
      active.starting = false;
      this.stageWatcher?.stopSession(id);
      this.planWatcher?.unwatch(id);
      if (this.active.get(id) === active) {
        this.active.delete(id);
      }
      if (active.client) {
        await active.client.close().catch(() => {});
      }
      const message = err instanceof Error ? err.message : String(err);
      await this.setStatus(active, closedWhileStarting ? 'idle' : 'error', closedWhileStarting ? undefined : { message });
      throw err;
    } finally {
      releaseStartup?.();
    }
  }

  private reportFirstPromptFailure(active: ActiveSession, error: unknown, requestId: string | undefined): void {
    const message = `The first prompt failed: ${error instanceof Error ? error.message : String(error)}`;
    if (!active.closing && !active.exited) {
      this.recordExternalEvent(active.meta.id, 'status', { status: 'error', message });
    }
    if (requestId !== undefined) {
      this.emit({ type: 'command.error', requestId, message });
    }
  }

  private async handleFailedWorktreeStartup(
    meta: SessionMeta,
    created: CreatedWorktree,
    env: NodeJS.ProcessEnv,
    error: unknown,
  ): Promise<void> {
    let reason: string;
    try {
      if (!(await this.store.get(meta.id))) {
        await rollbackCreatedWorktree(created, env);
        return;
      }
      reason = 'The session record already exists.';
    } catch (err) {
      reason = err instanceof Error ? err.message : String(err);
    }

    const { path: worktreePath, branch } = created.checkout;
    const startupError = error instanceof Error ? error.message : String(error);
    const message = `${startupError} Review worktree path "${worktreePath}" and branch "${branch}". ${reason}`;
    const failed: SessionMeta = { ...meta, status: 'error', updatedAt: new Date().toISOString() };
    try {
      await this.store.put(failed);
      this.emit({ type: 'session.updated', session: failed });
      await this.logAppEvent(failed.id, 'status', { status: 'error', message });
    } catch {
      // The metadata store can still be unavailable. The request error includes the checkout details.
    }
    throw new Error(message, { cause: error });
  }

  async open(id: string): Promise<SessionMeta> {
    this.assertRunning();
    if (this.worktreeOps.has(id)) {
      throw new Error('Wait for the worktree operation to finish before opening the session');
    }
    const existingOpen = this.opening.get(id);
    if (existingOpen) return existingOpen;
    const existingActive = this.active.get(id);
    if (existingActive && existingActive.client && !existingActive.exited && !existingActive.closing) {
      return existingActive.meta;
    }
    const operation = this.openSession(id);
    this.opening.set(id, operation);
    try {
      return await operation;
    } finally {
      if (this.opening.get(id) === operation) this.opening.delete(id);
    }
  }

  private async openSession(id: string): Promise<SessionMeta> {
    const aiHome = this.requireAiHome();
    const meta = await this.store.get(id);
    if (!meta) {
      throw new Error(`Session not found: ${id}`);
    }
    if (!meta.acpSessionId) {
      throw new Error(`Session ${id} cannot be opened: missing ACP session id`);
    }
    const namedRouteContext = await this.prepareNamedRouteOpen(meta.team, aiHome);
    const checkoutKey = await canonicalizePath(meta.checkout.path);
    const checkoutOwner: CheckoutOwner = { id, title: meta.title };

    this.assertRunning();
    const releaseStartup = this.claimCheckout(checkoutKey, checkoutOwner);
    const runOpen = async (): Promise<SessionMeta> => {
      const { log } = await this.getHistory(id);
      this.assertRunning();
      if (this.deleting.has(id)) throw new Error('Session is being deleted: ' + id);
      if (log.writeError) throw log.writeError;
      const active = createActiveSession(this.store.withRenamedTitle(meta), log, checkoutOwner, checkoutKey);
      this.active.set(id, active);
      this.stageWatcher?.startSession(id, meta.checkout.path, meta.team);

      try {
        await this.setStatus(active, 'starting');
        const catalog = await this.getCatalog(aiHome);
        active.catalog = catalog;
        assertStillOpening(active);

        const subscription = resolveSubscriptionForOpen(namedRouteContext?.subscriptions ?? await this.getSubscriptionsFn(), meta.team.coordinator);
        const resolvedPath = namedRouteContext?.resolvedPath ?? await this.getPathFn();
        const baseEnv = namedRouteContext?.baseEnv ?? this.resolveBaseEnv();
        await this.runPreLaunch(subscription, resolvedPath, baseEnv);
        assertStillOpening(active);
        if (meta.team.coordinator.backend === 'codex') {
          const ready = await preflight({ ...subscription, backend: 'codex' }, { getPath: async () => resolvedPath, baseEnv });
          if (!ready.ok) throw new Error(preflightFailureMessage(ready));
          assertStillOpening(active);
        }
        const launchSpec = buildLaunch({
          team: meta.team,
          checkout: meta.checkout,
          aiHome,
          subscription,
          homeDir: homeDirOf(baseEnv),
          path: resolvedPath,
          baseEnv,
          planPath: this.store.planPath(id),
        });

        const client = await AcpClient.start(launchSpec, this.makeHandlers(active), this.clientStartOptions(active));
        assertStillOpening(active);

        active.replayingLoad = true;
        let loaded;
        try {
          const systemPrompt = meta.team.coordinator.backend === 'codex' ? await roleText(meta.team, subscription, aiHome, { path: resolvedPath, baseEnv }) : undefined;
          loaded = await client.loadSession(meta.acpSessionId!, meta.checkout.path, undefined, systemPrompt);
        } finally {
          active.replayingLoad = false;
        }
        assertStillOpening(active);

        const modeId = this.resolveAcpModeId(catalog, meta.team.coordinator.backend, meta.mode);
        if (meta.team.coordinator.backend === 'codex') {
          await configureCoordinatorSession(client, loaded!, 'codex', resolveModelConfigValue(catalog, 'codex', meta.team.coordinator.model), meta.team.coordinator.effort, modeId);
        } else {
          await client.setMode(meta.acpSessionId!, modeId);
        }
        assertStillOpening(active);

        if (active.exited) {
          throw new Error('Agent process exited while opening session');
        }

        active.starting = false;
        this.planWatcher?.watch(id, this.store.planPath(id));
        if (active.meta.status !== 'idle') {
          await this.setStatus(active, 'idle');
        } else {
          this.emit({ type: 'session.updated', session: active.meta });
        }
        return active.meta;
      } catch (err) {
        const closedWhileOpening = active.closing;
        active.closing = true;
        active.starting = false;
        this.stageWatcher?.stopSession(id);
        this.planWatcher?.unwatch(id);
        if (this.active.get(id) === active) {
          this.active.delete(id);
        }
        if (active.client) {
          await active.client.close().catch(() => {});
        }
        if (!closedWhileOpening) {
          const message = err instanceof Error ? err.message : String(err);
          await this.setStatus(active, 'error', { message });
        }
        throw err;
      }
    };

    try {
      return await runOpen();
    } finally {
      releaseStartup();
    }
  }

  async prompt(id: string, text: string, attachments?: PromptAttachmentInput[], requestId?: string): Promise<void> {
    let active = this.active.get(id);
    if (active?.starting || this.opening.has(id)) {
      throw new Error('Session is starting; try again when it is ready');
    }
    if (!active || !active.client || active.exited || active.closing || !active.meta.acpSessionId) {
      if (await this.store.get(id)) {
        await this.open(id);
        active = this.active.get(id);
      }
    }
    if (!active || !active.client || active.exited || active.closing || !active.meta.acpSessionId) {
      throw new Error(`Session ${id} is not open`);
    }
    if (this.worktreeOps.has(id)) {
      throw new Error('Wait for the worktree operation to finish before sending a prompt');
    }
    const releaseTurn = this.claimCheckout(active.checkoutKey, active.checkoutOwner);
    try {
      if (active.meta.doneAt !== null) {
        active.meta = {
          ...active.meta,
          doneAt: null,
          updatedAt: new Date().toISOString(),
        };
        await this.store.put(active.meta);
        await this.logAppEvent(id, 'session.reopened', { reason: 'prompt' });
        this.emit({ type: 'session.updated', session: active.meta });
      }
      if (active.closing || active.exited) throw promptNotSentError(active);
      if (active.meta.status !== 'running' && !this.permissionBroker.hasPending(id)) {
        await this.setStatus(active, 'running');
      }
      await this.executePromptTurn(active, text, releaseTurn, attachments, requestId);
    } finally {
      releaseTurn();
    }
  }

  async cancel(id: string): Promise<void> {
    const active = this.active.get(id);
    if (!active || !active.client || active.exited || active.closing || !active.meta.acpSessionId) {
      throw new Error(`Session ${id} is not open`);
    }
    this.permissionBroker.cancelSession(id, 'cancelled');
    await active.client.cancel(active.meta.acpSessionId);
  }

  async setMode(id: string, mode: CoordinatorMode): Promise<SessionMeta> {
    if (!isCoordinatorMode(mode)) {
      throw new Error(`Invalid coordinator mode: ${String(mode)}`);
    }
    const active = this.active.get(id);
    if (active?.starting || this.opening.has(id)) {
      throw new Error('Session is starting; try again when it is ready');
    }
    if (active && active.client && !active.exited && !active.closing && active.meta.acpSessionId) {
      const catalog = active.catalog ?? (this.aiHome ? await this.getCatalog(this.aiHome) : null);
      const modeId = this.resolveAcpModeId(catalog, active.meta.team.coordinator.backend, mode);
      await active.client.setMode(active.meta.acpSessionId, modeId);
      const updated: SessionMeta = {
        ...active.meta,
        mode,
        updatedAt: new Date().toISOString(),
      };
      active.meta = updated;
      await this.store.put(updated);
      await this.logAppEvent(id, 'mode', { mode, source: 'user' });
      this.emit({ type: 'session.updated', session: updated });
      return updated;
    }

    const meta = await this.store.get(id);
    if (!meta) {
      throw new Error(`Session not found: ${id}`);
    }
    const updated: SessionMeta = {
      ...meta,
      mode,
      updatedAt: new Date().toISOString(),
    };
    await this.store.put(updated);
    await this.logAppEvent(id, 'mode', { mode, source: 'user', deferred: true });
    this.emit({ type: 'session.updated', session: updated });
    return updated;
  }

  async close(id: string): Promise<void> {
    const existingClose = this.closing.get(id);
    if (existingClose) {
      await existingClose;
      return;
    }
    const operation = this.closeSession(id);
    this.closing.set(id, operation);
    try {
      await operation;
    } finally {
      if (this.closing.get(id) === operation) {
        this.closing.delete(id);
      }
    }
  }

  private async closeSession(id: string): Promise<void> {
    const active = this.active.get(id);
    if (active) {
      // Closing the ACP connection can settle its prompts before the process exits.
      const releaseClose = this.checkoutClaims.get(active.checkoutKey)?.owner === active.checkoutOwner
        ? this.claimCheckout(active.checkoutKey, active.checkoutOwner)
        : undefined;
      try {
        active.closing = true;
        active.closeController.abort();
        this.permissionBroker.cancelSession(id, 'expired');
        this.stageWatcher?.stopSession(id);
        this.planWatcher?.unwatch(id);
        if (this.active.get(id) === active) {
          this.active.delete(id);
        }
        if (active.client) {
          await active.client.close();
        }
        await Promise.allSettled([...active.pendingTurns]);
        if (active.meta.status !== 'idle') {
          await this.setStatus(active, 'idle');
        }
        await active.log.flush().catch(() => {});
      } finally {
        releaseClose?.();
      }
      return;
    }

    const meta = await this.store.get(id);
    if (!meta) {
      throw new Error(`Session not found: ${id}`);
    }
    if (meta.status !== 'idle') {
      const updated: SessionMeta = {
        ...meta,
        status: 'idle',
        updatedAt: new Date().toISOString(),
      };
      await this.store.put(updated);
      const { log } = await this.getHistory(id);
      const event = log.append({
        dir: 'app',
        kind: 'status',
        payload: { status: 'idle' },
      });
      this.emit({ type: 'session.event', sessionId: id, event });
      this.emit({ type: 'session.updated', session: updated });
    }
    await this.histories.get(id)?.log.flush().catch(() => {});
  }

  async closeAll(waitForCommands?: () => Promise<void>): Promise<void> {
    this.shuttingDown = true;
    if (this.historyPruneTimer) clearTimeout(this.historyPruneTimer);
    const ids = [...this.active.keys()];
    await Promise.allSettled(ids.map((id) => this.close(id)));
    await Promise.allSettled([...this.closing.values()]);
    await Promise.allSettled([...this.creating, ...this.opening.values()]);
    // A startup may have published its ActiveSession after the first close snapshot.
    await Promise.allSettled([...this.active.keys()].map((id) => this.close(id)));
    await Promise.allSettled([...this.closing.values()]);
    this.permissionBroker.expireAll();
    this.stageWatcher?.close();
    this.planWatcher?.close();
    await waitForCommands?.();
    await Promise.allSettled(this.historyLookups.values());
    await Promise.allSettled(this.openingHistories.values());
    await Promise.allSettled([...this.histories.values()].map(({ log }) => log.flush()));
    await this.store.flush();
  }

  async answerPermission(
    sessionId: string,
    permissionId: string,
    optionId: string | null,
    remember = false,
  ): Promise<void> {
    await this.permissionBroker.answer(sessionId, permissionId, optionId, remember);
  }

  async previewMergeWorktree(id: string): Promise<WorktreeMergePreview> {
    const pending: { id: string; refs: WorktreeMergeRefs | null } = { id: crypto.randomUUID(), refs: null };
    this.mergePreviews.set(id, pending);
    try {
      const { checkout } = await this.getMergeCheckout(id);
      const gitEnv = { ...this.resolveBaseEnv(), PATH: await this.getPathFn() };
      const preview = await previewWorktreeMerge(checkout, gitEnv);
      if (this.mergePreviews.get(id) !== pending) {
        throw new Error('This merge preview was superseded. Open a new preview to continue.');
      }
      if (!preview.ok) return preview;
      if (preview.summary.commitCount === 0) {
        return { ok: true, nothingToMerge: true, summary: preview.summary };
      }

      pending.refs = preview.refs;
      return { ok: true, previewId: pending.id, summary: preview.summary };
    } finally {
      if (!pending.refs && this.mergePreviews.get(id) === pending) {
        this.mergePreviews.delete(id);
      }
    }
  }

  private async getMergeCheckout(id: string) {
    const active = this.active.get(id);
    const meta = active?.meta ?? (await this.store.get(id));
    if (!meta) {
      throw new Error(`Session not found: ${id}`);
    }
    if (meta.checkout.kind !== 'worktree') {
      throw new Error('Session is not on a worktree');
    }
    if (LIVE_STATUSES.has(meta.status) || Boolean(active?.starting) || this.opening.has(id)) {
      throw new Error('Wait for the session to finish before merging');
    }
    const owner: CheckoutOwner = { id: meta.id, title: meta.title };
    return { owner, checkout: meta.checkout };
  }

  async mergeWorktree(id: string, previewId: string, requestId?: string): Promise<MergeWorktreeResult> {
    if (this.worktreeOps.has(id)) {
      throw new Error('A worktree operation is already in progress for this session');
    }
    this.worktreeOps.add(id);
    try {
      const { owner, checkout } = await this.getMergeCheckout(id);
      const mainCheckoutKey = await canonicalizePath(checkout.repo);
      const preview = this.mergePreviews.get(id);
      if (!preview?.refs || preview.id !== previewId) {
        throw new Error('Open a new merge preview before confirming the merge');
      }
      if (this.mergingRepos.has(checkout.repo)) {
        throw new Error('A merge is already in progress for this repository');
      }
      const releaseMainCheckout = this.claimCheckout(mainCheckoutKey, owner);
      this.mergePreviews.delete(id);
      this.mergingRepos.add(checkout.repo);
      let result: MergeWorktreeResult;
      try {
        const gitEnv = { ...this.resolveBaseEnv(), PATH: await this.getPathFn() };
        result = await gitMergeWorktree(checkout, gitEnv, preview.refs);
      } finally {
        this.mergingRepos.delete(checkout.repo);
        releaseMainCheckout();
      }

      if (result.ok && 'commit' in result) {
        await this.logAppEvent(id, 'merge', {
          branch: checkout.branch,
          base: checkout.base,
          commit: result.commit,
        });
      }
      this.emit({
        type: 'worktree.result',
        ...(requestId !== undefined ? { requestId } : {}),
        sessionId: id,
        action: 'merge',
        ...result,
      });
      return result;
    } finally {
      this.worktreeOps.delete(id);
    }
  }

  async removeWorktree(id: string, requestId?: string): Promise<void> {
    if (this.worktreeOps.has(id)) {
      throw new Error('A worktree operation is already in progress for this session');
    }
    this.worktreeOps.add(id);
    try {
      const active = this.active.get(id);
      const meta = active?.meta ?? (await this.store.get(id));
      if (!meta) {
        throw new Error(`Session not found: ${id}`);
      }
      if (meta.checkout.kind !== 'worktree') {
        throw new Error('Session is not on a worktree');
      }
      if (LIVE_STATUSES.has(meta.status) || Boolean(active?.starting) || this.opening.has(id)) {
        throw new Error('Session is live; close or wait for it before removing the worktree');
      }

      const resolvedPath = await this.getPathFn();
      const baseEnv = this.resolveBaseEnv();
      const gitEnv: NodeJS.ProcessEnv = { ...baseEnv, PATH: resolvedPath };
      await assertWorktreeRemovable(meta.checkout, gitEnv);

      if (this.active.has(id) || this.closing.has(id)) {
        await this.close(id);
      }

      await gitRemoveWorktree(meta.checkout, gitEnv);
      this.mergePreviews.delete(id);
      await this.logAppEvent(id, 'worktree.removed', {
        branch: meta.checkout.branch,
        base: meta.checkout.base,
        path: meta.checkout.path,
      });
      this.emit({
        type: 'worktree.result',
        ...(requestId !== undefined ? { requestId } : {}),
        sessionId: id,
        action: 'remove',
        ok: true,
      });
    } finally {
      this.worktreeOps.delete(id);
    }
  }

  async getWorktreeStatus(id: string): Promise<WorktreeStatus> {
    const meta = this.active.get(id)?.meta ?? (await this.store.get(id));
    if (!meta) {
      throw new Error(`Session not found: ${id}`);
    }
    if (meta.checkout.kind !== 'worktree') {
      return {
        isWorktree: false,
        exists: false,
        dirty: false,
        unmerged: false,
        dirtyFiles: [],
        unmergedCommits: 0,
      };
    }
    const resolvedPath = await this.getPathFn();
    const baseEnv = this.resolveBaseEnv();
    const gitEnv: NodeJS.ProcessEnv = { ...baseEnv, PATH: resolvedPath };
    return inspectWorktree(meta.checkout, gitEnv);
  }

  async markDone(
    id: string,
    opts: { removeWorktree: boolean; force?: boolean },
    requestId?: string,
  ): Promise<SessionMeta> {
    if (this.worktreeOps.has(id)) {
      throw new Error('A worktree operation is already in progress for this session');
    }
    this.worktreeOps.add(id);
    try {
      const meta = this.active.get(id)?.meta ?? (await this.store.get(id));
      if (!meta) {
        throw new Error(`Session not found: ${id}`);
      }

      let wtStatus: WorktreeStatus | null = null;
      let gitEnv: NodeJS.ProcessEnv | undefined;
      if (opts.removeWorktree && meta.checkout.kind === 'worktree') {
        const resolvedPath = await this.getPathFn();
        const baseEnv = this.resolveBaseEnv();
        gitEnv = { ...baseEnv, PATH: resolvedPath };
        wtStatus = await inspectWorktree(meta.checkout, gitEnv);
        if (wtStatus.isWorktree && wtStatus.exists && (wtStatus.dirty || wtStatus.unmerged) && !opts.force) {
          throw new Error('Worktree has uncommitted changes or unmerged commits; confirm removal to proceed');
        }
      }

      if (this.active.has(id) || this.closing.has(id) || LIVE_STATUSES.has(meta.status)) {
        await this.close(id);
      }

      let removed = false;
      if (opts.removeWorktree && meta.checkout.kind === 'worktree' && wtStatus?.isWorktree && wtStatus.exists) {
        await gitRemoveWorktree(meta.checkout, gitEnv, { force: Boolean(opts.force) });
        this.mergePreviews.delete(id);
        removed = true;
        await this.logAppEvent(id, 'worktree.removed', {
          branch: meta.checkout.branch,
          base: meta.checkout.base,
          path: meta.checkout.path,
        });
        this.emit({
          type: 'worktree.result',
          ...(requestId !== undefined ? { requestId } : {}),
          sessionId: id,
          action: 'remove',
          ok: true,
        });
      }

      const stored = (await this.store.get(id)) ?? meta;
      const now = new Date().toISOString();
      const updated: SessionMeta = {
        ...stored,
        doneAt: stored.doneAt ?? now,
        updatedAt: now,
      };
      await this.store.put(updated);
      await this.logAppEvent(id, 'session.done', { removeWorktree: removed });
      this.emit({
        type: 'session.updated',
        session: updated,
        ...(requestId !== undefined ? { requestId } : {}),
      });
      return updated;
    } finally {
      this.worktreeOps.delete(id);
    }
  }

  async reopen(id: string, requestId?: string): Promise<SessionMeta> {
    const active = this.active.get(id);
    const meta = active?.meta ?? (await this.store.get(id));
    if (!meta) {
      throw new Error(`Session not found: ${id}`);
    }
    if (meta.doneAt !== null) {
      const updated: SessionMeta = {
        ...meta,
        doneAt: null,
        updatedAt: new Date().toISOString(),
      };
      if (active) {
        active.meta = updated;
      }
      await this.store.put(updated);
      await this.logAppEvent(id, 'session.reopened', { reason: 'user' });
      this.emit({
        type: 'session.updated',
        session: updated,
        ...(requestId !== undefined ? { requestId } : {}),
      });
      return updated;
    }
    this.emit({
      type: 'session.updated',
      session: meta,
      ...(requestId !== undefined ? { requestId } : {}),
    });
    return meta;
  }

  async rename(id: string, input: string, requestId?: string): Promise<SessionMeta> {
    this.assertRunning();
    const title = normalizeSessionTitle(input);
    if (!title) throw new Error(`Enter a session title from 1 to ${MAX_SESSION_TITLE_LENGTH} characters on one line.`);
    if (this.worktreeOps.has(id)) throw new Error('A session action is already in progress');
    this.worktreeOps.add(id);
    try {
      const saved = await this.store.rename(id, title);
      const active = this.active.get(id);
      if (active) active.meta = this.store.withRenamedTitle(active.meta);
      const meta = active?.meta ?? saved;
      this.emit({ type: 'session.updated', session: meta, requestId });
      return meta;
    } finally {
      this.worktreeOps.delete(id);
    }
  }

  async delete(
    id: string,
    opts: { removeWorktree: boolean; force?: boolean },
    requestId?: string,
  ): Promise<void> {
    if (this.worktreeOps.has(id)) {
      throw new Error('A worktree operation is already in progress for this session');
    }
    this.worktreeOps.add(id);
    try {
      const meta = this.active.get(id)?.meta ?? (await this.store.get(id));
      if (!meta) {
        throw new Error(`Session not found: ${id}`);
      }

      let wtStatus: WorktreeStatus | null = null;
      let gitEnv: NodeJS.ProcessEnv | undefined;
      if (opts.removeWorktree && meta.checkout.kind === 'worktree') {
        const resolvedPath = await this.getPathFn();
        const baseEnv = this.resolveBaseEnv();
        gitEnv = { ...baseEnv, PATH: resolvedPath };
        wtStatus = await inspectWorktree(meta.checkout, gitEnv);
        if (wtStatus.isWorktree && wtStatus.exists && (wtStatus.dirty || wtStatus.unmerged) && !opts.force) {
          throw new Error('Worktree has uncommitted changes or unmerged commits; confirm removal to proceed');
        }
      }

      this.deleting.add(id);
      if (this.active.has(id) || this.closing.has(id) || LIVE_STATUSES.has(meta.status)) await this.close(id);
      await this.opening.get(id)?.catch(() => {});
      if (this.active.has(id) || this.closing.has(id)) await this.close(id);

      if (opts.removeWorktree && meta.checkout.kind === 'worktree' && wtStatus?.isWorktree && wtStatus.exists) {
        await gitRemoveWorktree(meta.checkout, gitEnv, { force: Boolean(opts.force) });
      }
      await removeCheckoutAttachments(meta.checkout.path, id);

      this.planWatcher?.unwatch(id);
      this.stageWatcher?.forgetSession(id);
      this.mergePreviews.delete(id);
      this.discarding.add(id);
      this.historyLookups.delete(id);
      await this.openingHistories.get(id)?.catch(() => {});
      await this.histories.get(id)?.log.flush().catch(() => {});
      await this.store.delete(id);
      this.histories.delete(id);
      this.emit({
        type: 'session.deleted',
        sessionId: id,
        ...(requestId !== undefined ? { requestId } : {}),
      });
    } finally {
      this.discarding.delete(id);
      this.deleting.delete(id);
      this.worktreeOps.delete(id);
    }
  }

  listLiveSessions(): SessionMeta[] {
    return this.liveSessions();
  }

  private liveSessions(): SessionMeta[] {
    const result: SessionMeta[] = [];
    for (const entry of this.active.values()) {
      const status = entry.meta.status;
      if (status === 'starting' || status === 'running' || status === 'waiting') {
        result.push(entry.meta);
      }
    }
    return result;
  }

  private claimCheckout(checkoutPath: string, owner: CheckoutOwner): () => void {
    const existing = this.checkoutClaims.get(checkoutPath);
    if (existing && existing.owner !== owner) {
      const holder = this.active.get(existing.owner.id)?.meta ?? existing.owner;
      throw new Error(`Checkout is already in use by live session "${holder.title || holder.id}". Wait for it to finish and try again.`);
    }
    const claim = existing ?? { owner, count: 0 };
    claim.count += 1;
    this.checkoutClaims.set(checkoutPath, claim);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      claim.count -= 1;
      if (claim.count === 0) this.checkoutClaims.delete(checkoutPath);
    };
  }

  private assertRunning(): void {
    if (this.shuttingDown) throw new Error('The app is shutting down');
  }

  private assertStillStarting(active: ActiveSession): void {
    if (this.shuttingDown || active.closing) throw new Error('Session was closed while starting');
  }

  private enqueueCreate<T>(task: () => Promise<T>): Promise<T> {
    const run = this.createQueue.catch(() => {}).then(task);
    this.createQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private requireAiHome(): string {
    if (!this.aiHome) {
      throw new Error('ai-orchestrator home not found; run install.sh');
    }
    return this.aiHome;
  }

  private async prepareNamedRouteOpen(team: Team, aiHome: string) {
    assertActiveTeam(team);
    if (!hasNamedImplementers(team)) return undefined;
    const subscriptions = await this.getSubscriptionsFn();
    resolveImplementerRoutes(team.implementers, subscriptions);
    const resolvedPath = await this.getPathFn();
    const baseEnv = this.resolveBaseEnv();
    await requireNamedImplementerCli(aiHome, resolvedPath, baseEnv);
    return { subscriptions, resolvedPath, baseEnv };
  }

  private async getCatalog(aiHome: string): Promise<Catalog | null> {
    try {
      return await loadCatalog(aiHome);
    } catch {
      return null;
    }
  }

  private resolveAcpModeId(catalog: Catalog | null, backend: CoordinatorBackend, mode: CoordinatorMode): string {
    if (catalog && !catalog.coordinators[backend].modes.some((option) => option.mode === mode)) {
      throw new Error(`${backend} does not support coordinator mode ${mode}`);
    }
    return catalog ? acpModeId(catalog, backend, mode) : mode;
  }

  private resolveBaseEnv(): NodeJS.ProcessEnv {
    if (typeof this.baseEnvOption === 'function') {
      return this.baseEnvOption();
    }
    return this.baseEnvOption ?? process.env;
  }

  private lookupHistory(id: string): Promise<SessionHistory | null> {
    if (this.discarding.has(id)) return Promise.resolve(null);
    const existing = this.historyLookups.get(id);
    if (existing) return existing;
    const lookup: Promise<SessionHistory | null> = this.store.get(id).then(async (meta) => {
      if (!meta || this.historyLookups.get(id) !== lookup) return null;
      const history = await this.getHistory(id);
      return this.historyLookups.get(id) === lookup ? history : null;
    }).finally(() => {
      if (this.historyLookups.get(id) === lookup) this.historyLookups.delete(id);
    });
    this.historyLookups.set(id, lookup);
    return lookup;
  }

  private async getHistory(id: string): Promise<SessionHistory> {
    const existing = this.histories.get(id);
    if (existing) {
      this.histories.delete(id);
      this.histories.set(id, existing);
      this.pruneHistories();
      return existing;
    }
    const opening = this.openingHistories.get(id);
    if (opening) return opening;
    const activity = createActivityProjection();
    const references = createStageReferenceProjection();
    const stageLinks = new Map<string, string | null>();
    const pending = EventLog.open(this.store.eventLogPath(id), (error) => this.reportSaveError(id, 'event log', error), (event) => {
      activity.observe(event);
      references.observe(event);
      const link = event.dir === 'app' && event.kind === 'stage.linked' ? stageLinkFromPayload(event.payload) : null;
      if (link) stageLinks.set(link.stageId, link.toolCallId);
    }).then((log) => {
      const history = { log, activity, references, stageLinks };
      this.histories.set(id, history);
      this.pruneHistories();
      return history;
    }).finally(() => {
      this.openingHistories.delete(id);
    });
    this.openingHistories.set(id, pending);
    return pending;
  }

  private pruneHistories(): void {
    if (this.histories.size <= MAX_CACHED_HISTORIES || this.historyPruneTimer || this.shuttingDown) return;
    this.historyPruneTimer = setTimeout(() => {
      this.historyPruneTimer = null;
      if (this.creating.size) return;
      for (const [id, history] of this.histories) {
        if (this.histories.size <= MAX_CACHED_HISTORIES) break;
        if (history.log.canEvict && !this.active.has(id) && !this.opening.has(id) && !this.closing.has(id) && !this.deleting.has(id)) {
          this.histories.delete(id);
        }
      }
    }, 0);
    this.historyPruneTimer.unref();
  }

  private saveMetaInBackground(meta: SessionMeta): void {
    void this.store.put(meta).catch((error: unknown) => this.reportSaveError(meta.id, 'session details', error));
  }

  private reportSaveError(id: string, what: string, error: unknown): void {
    console.error('Session ' + id + ': could not save the ' + what, error);
    this.emit({ type: 'session.logError', sessionId: id });
    if (this.active.has(id)) void this.close(id).catch(() => {});
  }

  private emit(event: ServerEvent): void {
    if (event.type === 'session.updated') {
      const session = this.store.withRenamedTitle(event.session);
      if (session !== event.session) event = { ...event, session };
    }
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  private runPreLaunch(sub: Subscription, resolvedPath: string, baseEnv: NodeJS.ProcessEnv): Promise<void> {
    const command = sub.preLaunchCommand;
    if (!command) {
      return Promise.resolve();
    }
    const key = preLaunchKey(sub, command);
    const existing = this.preLaunchRuns.get(key);
    if (existing) {
      return existing;
    }
    const env = buildChildEnv(baseEnv, sub, { path: resolvedPath, homeDir: homeDirOf(baseEnv) });
    const run = runPreLaunchCommand(sub, command, env).catch((err: unknown) => {
      this.preLaunchRuns.delete(key);
      throw err;
    });
    this.preLaunchRuns.set(key, run);
    return run;
  }

  private async setStatus(
    active: ActiveSession,
    status: SessionStatus,
    extra?: Record<string, unknown>,
  ): Promise<void> {
    if (active.meta.status === status && !extra) {
      return;
    }
    active.meta = {
      ...active.meta,
      status,
      updatedAt: new Date().toISOString(),
    };
    const snapshot = active.meta;
    if (this.discarding.has(snapshot.id)) return;
    await this.store.put(snapshot);
    if (this.discarding.has(snapshot.id)) return;
    const { log } = await this.getHistory(snapshot.id);
    if (this.discarding.has(snapshot.id)) return;
    const event = log.append({
      dir: 'app',
      kind: 'status',
      payload: extra ? { status, ...extra } : { status },
    });
    this.emit({ type: 'session.event', sessionId: snapshot.id, event });
    if (status === 'idle' || status === 'error' || status === 'disconnected') {
      await log.flush().catch(() => {});
    }
    if (active.meta === snapshot && !this.discarding.has(snapshot.id)) {
      this.emit({ type: 'session.updated', session: snapshot });
    }
  }

  private async executePromptTurn(
    active: ActiveSession,
    text: string,
    releaseTurn: () => void,
    attachments: PromptAttachmentInput[] | undefined,
    requestId: string | undefined,
  ): Promise<void> {
    if (active.closing || active.exited) throw promptNotSentError(active);
    const client = active.client;
    const acpSessionId = active.meta.acpSessionId;
    if (!client || !acpSessionId) {
      throw new Error(`Session ${active.meta.id} is not open`);
    }
    active.inFlightPrompts += 1;
    const turnPromise = (async () => {
      try {
        let content: string | ContentBlock[] = text;
        if (attachments && attachments.length > 0) {
          const prepared = await this.prepareAttachmentsFn({
            sessionId: active.meta.id,
            attachments,
            checkoutPath: active.meta.checkout.path,
            attachmentsDir: this.store.attachmentsDir(active.meta.id),
            getPath: this.getPathFn,
            baseEnv: this.resolveBaseEnv(),
            signal: active.closeController.signal,
          });
          if (active.closing || active.exited) throw promptNotSentError(active);
          content = buildPromptBlocks(text, prepared.blocks);
          active.pendingPromptAttachments.push(prepared.refs);
        }
        const turn = client.prompt(acpSessionId, content);
        if (requestId !== undefined) {
          this.emit({ type: 'prompt.accepted', requestId, sessionId: active.meta.id });
        }
        await this.waitForPromptCompletion(active, turn);
      } finally {
        active.inFlightPrompts -= 1;
        releaseTurn();
        if (
          !active.closing &&
          !active.exited &&
          active.inFlightPrompts === 0 &&
          !this.permissionBroker.hasPending(active.meta.id)
        ) {
          await this.setStatus(active, 'idle');
        }
      }
    })();
    active.pendingTurns.add(turnPromise);
    try {
      await turnPromise;
    } finally {
      active.pendingTurns.delete(turnPromise);
    }
  }

  private async waitForPromptCompletion(
    active: ActiveSession,
    promptPromise: Promise<{ stopReason: string }>,
  ): Promise<void> {
    try {
      await promptPromise;
    } catch (err) {
      if (active.closing || active.exited) {
        return;
      }
      await Promise.race([active.exitPromise, delay(CRASH_GRACE_MS)]);
      if (active.closing || active.exited) {
        return;
      }
      throw err;
    }
  }

  private makeHandlers(active: ActiveSession): ClientHandlers {
    return {
      onUpdate: (_acpSessionId, update) => {
        if (active.replayingLoad || active.closing || active.exited) {
          return;
        }
        if (!active.meta.manualTitle && isRecord(update) && update.sessionUpdate === 'session_info_update' && typeof update.title === 'string') {
          const nextTitle = update.title.trim();
          if (nextTitle && nextTitle !== active.meta.title) {
            active.meta = {
              ...active.meta,
              title: nextTitle,
              updatedAt: new Date().toISOString(),
            };
            const snapshot = active.meta;
            this.saveMetaInBackground(snapshot);
            this.emit({ type: 'session.updated', session: snapshot });
          }
        }
        if (
          isRecord(update) &&
          update.sessionUpdate === 'current_mode_update' &&
          typeof update.currentModeId === 'string' &&
          active.catalog
        ) {
          const nextMode = modeFromAcpId(active.catalog, active.meta.team.coordinator.backend, update.currentModeId);
          if (nextMode !== null && nextMode !== active.meta.mode) {
            active.meta = {
              ...active.meta,
              mode: nextMode,
              updatedAt: new Date().toISOString(),
            };
            const snapshot = active.meta;
            this.saveMetaInBackground(snapshot);
            this.recordExternalEvent(snapshot.id, 'mode', { mode: nextMode, source: 'agent' });
            this.emit({ type: 'session.updated', session: snapshot });
          }
        }
      },
      onPermission: async (req) => {
        if (active.closing || active.exited) return { cancelled: true };
        if (this.onPermissionHandler) {
          return this.onPermissionHandler(active.meta.id, req);
        }
        return this.permissionBroker.request(active.meta.id, req);
      },
      onRaw: (dir, message) => {
        if (active.closing || active.exited) return;
        if (active.replayingLoad && dir === 'in' && isSessionUpdateMessage(message)) {
          return;
        }
        const kind = classifyAcpKind(message);
        let loggedPayload = message;
        if (dir === 'out' && kind === 'session/prompt') {
          const refs = active.pendingPromptAttachments.shift();
          loggedPayload = sanitizePromptMessage(message, refs);
        }
        const event = active.log.append({
          dir,
          kind,
          payload: loggedPayload,
        });
        this.emit({ type: 'session.event', sessionId: active.meta.id, event });
        if (
          dir === 'in' && kind === 'session/update' && isRecord(message) && isRecord(message.params) &&
          isRecord(message.params.update)
        ) {
          const update = message.params.update;
          if (
            (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') &&
            typeof update.toolCallId === 'string' && update.toolCallId
          ) {
            this.stageWatcher?.observeToolUpdate(active.meta.id, update.toolCallId, update);
            this.permissionBroker.observeToolUpdate(active.meta.id, update);
          }
        }
      },
    };
  }

  private clientStartOptions(active: ActiveSession): StartOptions {
    return {
      onSpawn: (client) => {
        active.client = client;
        client.onExit((info) => this.handleUnexpectedExit(active, info));
      },
      ...(this.agentStartupTimeoutMs !== undefined ? { startupTimeoutMs: this.agentStartupTimeoutMs } : {}),
    };
  }

  private handleUnexpectedExit(active: ActiveSession, info: ExitInfo): void {
    active.exited = true;
    active.resolveExit();
    if (active.closing || active.starting) {
      return;
    }
    this.permissionBroker.cancelSession(active.meta.id, 'expired');
    this.stageWatcher?.stopSession(active.meta.id);
    this.planWatcher?.unwatch(active.meta.id);
    if (this.active.get(active.meta.id) === active) {
      this.active.delete(active.meta.id);
    }
    void this.setStatus(active, 'disconnected', {
      code: info.code,
      signal: info.signal,
      stderrTail: info.stderrTail,
    });
  }
}
