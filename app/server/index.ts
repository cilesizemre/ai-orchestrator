import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import express, { type ErrorRequestHandler } from 'express';
import { inspectLocalPath, localFileAction, resolveFileUrlPath } from '../electron/links.js';
import type { ClientCommand, ServerEvent } from '../shared/protocol.js';
import type { StageLogEvent } from '../shared/stageLogs.js';
import { isCoordinatorSubscription } from '../shared/subscriptions.js';
import type { SessionMeta, StageView, Subscription, Team } from '../shared/types.js';
import { preflight } from './acp/preflight.js';
import { readSubagentRuns } from './activity/subagents.js';
import { loadCatalog } from './catalog/catalog.js';
import type { CliRoutesContext } from './cli/context.js';
import { createAiRunner, createImplRunner } from './cli/implRunner.js';
import { registerCliRoutes } from './cli/routes.js';
import { loginPath } from './env/loginPath.js';
import { parsePatch } from './impl/patch.js';
import { PlanWatcher, readPlan } from './impl/planReader.js';
import { isValidStageId } from './impl/stageCommands.js';
import { finalStageKey } from './impl/stageLifecycle.js';
import { isReadableLogRound } from './impl/stageLogs.js';
import { StageReader } from './impl/stageReader.js';
import { StageWatcher } from './impl/stageWatcher.js';
import { createWorkspaceActions, parseWorkspaceRequest } from './impl/workspaceActions.js';
import { createNotificationTracker, createTestNotification, type NotifyPayload } from './notifications.js';
import { PermissionBroker } from './permissions/broker.js';
import { readProtectedNames } from './permissions/rules.js';
import { QuotaService } from './quota/quota.js';
import { discoverRepos, findKnownRepo } from './repos/discover.js';
import { defaultRootsFile, readRoots } from './repos/roots.js';
import { registerRepoRoutes } from './repos/routes.js';
import { checkHost, generateToken, isAllowedOrigin, requireToken, setContentSecurityPolicy } from './security.js';
import { acquireServerLock, type ServerLock } from './serverLock.js';
import { SessionManager } from './sessions/sessionManager.js';
import { SessionStore } from './sessions/sessionStore.js';
import { createSettingsStore, InvalidSettingsError } from './settings/settingsStore.js';
import { attachWebSocketServer } from './ws.js';

export type { NotifyPayload };

const execFileAsync = promisify(execFile);
function eventQueryInteger(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  // Accept decimal, nonnegative event sequence numbers and limits.
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

const FILE_SEARCH_LIMIT = 20;
const GIT_LS_FILES_TIMEOUT_MS = 5_000;
const GIT_LS_FILES_MAX_BUFFER = 10 * 1024 * 1024;
// The CLI's default round timeout is two hours.
const STAGE_LOG_FOLLOW_TIMEOUT_MS = 125 * 60_000;

// Match hashed stored attachment filenames (<sha256>.<ext>).
const ATTACHMENT_NAME_RE = /^[a-f0-9]{64}\.[a-z0-9]+$/i;

const ATTACHMENT_CONTENT_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function scoreFuzzyFile(filePath: string, queryLower: string): number | null {
  const lower = filePath.toLowerCase();
  const baseStart = lower.lastIndexOf('/') + 1;
  const base = lower.slice(baseStart);

  if (base === queryLower) {
    return 10_000 - filePath.length;
  }
  if (base.startsWith(queryLower)) {
    return 8_000 - filePath.length;
  }
  if (lower.startsWith(queryLower)) {
    return 7_000 - filePath.length;
  }
  const baseIndex = base.indexOf(queryLower);
  if (baseIndex !== -1) {
    return 6_000 - baseIndex * 10 - filePath.length;
  }
  const fullIndex = lower.indexOf(queryLower);
  if (fullIndex !== -1) {
    return 4_000 - fullIndex * 5 - filePath.length;
  }

  let qi = 0;
  let score = 0;
  let prevMatch = -2;
  for (let i = 0; i < lower.length && qi < queryLower.length; i += 1) {
    if (lower[i] === queryLower[qi]) {
      if (i === prevMatch + 1) {
        score += 20;
      }
      if (i >= baseStart) {
        score += 10;
      }
      const prevChar = i > 0 ? lower[i - 1] : '/';
      if (prevChar === '/' || prevChar === '-' || prevChar === '_' || prevChar === '.') {
        score += 15;
      }
      prevMatch = i;
      qi += 1;
    }
  }
  if (qi < queryLower.length) {
    return null;
  }
  return 1_000 + score - filePath.length;
}

function filterSessionFiles(files: string[], query: string): string[] {
  const trimmed = query.trim();
  if (!trimmed) {
    return files.slice(0, FILE_SEARCH_LIMIT);
  }
  const queryLower = trimmed.toLowerCase();
  const scored: Array<{ file: string; score: number }> = [];
  for (const file of files) {
    const score = scoreFuzzyFile(file, queryLower);
    if (score !== null) {
      scored.push({ file, score });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
  return scored.slice(0, FILE_SEARCH_LIMIT).map((item) => item.file);
}

export interface BusEventMap {
  'server.ready': { port: number };
  'server.closing': undefined;
  notify: NotifyPayload;
}

export interface EventBus {
  on<K extends keyof BusEventMap>(event: K, listener: (payload: BusEventMap[K]) => void): () => void;
  once<K extends keyof BusEventMap>(event: K, listener: (payload: BusEventMap[K]) => void): () => void;
  off<K extends keyof BusEventMap>(event: K, listener: (payload: BusEventMap[K]) => void): void;
  emit<K extends keyof BusEventMap>(event: K, payload: BusEventMap[K]): void;
}

export interface StartServerOptions {
  port?: number;
  dataDir: string;
  staticDir?: string;
  aiHome?: string;
  isPackaged?: boolean;
  rootsFile?: string;
  chooseFolder?: () => Promise<string | null>;
  stateRoot?: string;
  claudeProjectsRoot?: string;
  quotaImplBin?: string;
  getPath?: () => Promise<string>;
  baseEnv?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv);
  sendTestNotification?: (payload: NotifyPayload) => Promise<void>;
  openFile?: (filePath: string) => Promise<void>;
  revealFile?: (filePath: string) => Promise<void>;
}

async function openLocalFile(filePath: string): Promise<void> {
  if (process.platform === 'darwin') {
    await execFileAsync('open', [filePath], { shell: false });
    return;
  }
  if (process.platform === 'win32') {
    await execFileAsync('cmd', ['/c', 'start', '', filePath], { shell: false });
    return;
  }
  await execFileAsync('xdg-open', [filePath], { shell: false });
}

async function revealLocalFile(filePath: string): Promise<void> {
  if (process.platform === 'darwin') {
    await execFileAsync('open', ['-R', filePath], { shell: false });
    return;
  }
  await openLocalFile(path.dirname(filePath));
}

function hasCatalogFile(dir: string): boolean {
  try {
    return fsSync.statSync(path.join(dir, 'config', 'catalog.json')).isFile();
  } catch {
    return false;
  }
}

function resolveAiHomeFromLocalRepo(moduleDir: string): string | null {
  for (const rel of [path.resolve(moduleDir, '..', '..'), path.resolve(moduleDir, '..', '..', '..')]) {
    if (hasCatalogFile(rel)) {
      return rel;
    }
  }
  return null;
}

function resolveAiHomeFromPath(pathEnv: string): string | null {
  for (const entry of pathEnv.split(path.delimiter)) {
    if (!entry) {
      continue;
    }
    const candidate = path.join(entry, 'impl');
    try {
      fsSync.accessSync(candidate, fsSync.constants.X_OK);
      const real = fsSync.realpathSync(candidate);
      const root = path.resolve(real, '..', '..');
      if (hasCatalogFile(root)) {
        return root;
      }
    } catch {
      continue;
    }
  }
  return null;
}

export interface ResolveAiHomeOptions {
  isPackaged?: boolean;
  moduleDir?: string;
}

export function resolveDefaultAiHome(
  pathEnv: string,
  baseEnv: NodeJS.ProcessEnv,
  opts: ResolveAiHomeOptions = {},
): string | null {
  const envHome = baseEnv.AI_ORCHESTRATOR_HOME;
  if (envHome && hasCatalogFile(envHome)) {
    return envHome;
  }

  const moduleDir = opts.moduleDir ?? import.meta.dirname;
  if (opts.isPackaged) {
    return resolveAiHomeFromPath(pathEnv) ?? resolveAiHomeFromLocalRepo(moduleDir);
  }
  return resolveAiHomeFromLocalRepo(moduleDir) ?? resolveAiHomeFromPath(pathEnv);
}

export interface RunningSessionSummary {
  title: string;
  stages: string[];
}

export interface RunningServer {
  port: number;
  token: string;
  url: string;
  aiHome: string | null;
  close(): Promise<void>;
  bus: EventBus;
  setUpdating(updating: boolean): void;
  getActiveSessionCount(): number;
  getRunningSessions(): RunningSessionSummary[];
}

function createEventBus(): EventBus {
  const emitter = new EventEmitter();
  return {
    on(event, listener) {
      emitter.on(event, listener);
      return () => {
        emitter.off(event, listener);
      };
    },
    once(event, listener) {
      emitter.once(event, listener);
      return () => {
        emitter.off(event, listener);
      };
    },
    off(event, listener) {
      emitter.off(event, listener);
    },
    emit(event, payload) {
      emitter.emit(event, payload);
    },
  };
}

export async function startServer(opts: StartServerOptions): Promise<RunningServer> {
  await fs.mkdir(opts.dataDir, { recursive: true });
  const serverLock = await acquireServerLock(opts.dataDir);
  try {
    return await startLockedServer(opts, serverLock);
  } catch (err) {
    await serverLock.release();
    throw err;
  }
}

async function startLockedServer(opts: StartServerOptions, serverLock: ServerLock): Promise<RunningServer> {
  const canonicalDataDir = await fs.realpath(opts.dataDir);
  const token = generateToken();
  const bus = createEventBus();
  let boundPort = 0;

  const app = express();
  app.disable('x-powered-by');
  app.use(setContentSecurityPolicy(() => boundPort));
  app.use(checkHost(() => boundPort));
  if (opts.staticDir) {
    app.use(express.static(opts.staticDir));
  }
  app.use(requireToken(token));
  app.use(express.json());

  const startupBaseEnv = typeof opts.baseEnv === 'function' ? opts.baseEnv() : (opts.baseEnv ?? process.env);
  const firstLaunch = await fs.lstat(path.join(opts.dataDir, 'settings.json'))
    .then(() => false, (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
  const settingsStore = createSettingsStore(opts.dataDir);
  let cachedNotifications = (await settingsStore.read()).notifications;
  let closed = false;
  const aiHome =
    opts.aiHome ??
    resolveDefaultAiHome(await (opts.getPath ?? loginPath)(), startupBaseEnv, {
      isPackaged: opts.isPackaged,
    });
  const rootsHome = startupBaseEnv.HOME || os.homedir();
  const rootsFile = path.resolve((opts.rootsFile ?? startupBaseEnv.AI_ORCHESTRATOR_ROOTS_FILE) || defaultRootsFile(rootsHome));
  const loadRoots = () => readRoots(rootsFile, rootsHome);
  const listRepos = async () => discoverRepos(await loadRoots());
  const findRepo = async (repoPath: string) => findKnownRepo(await loadRoots(), repoPath);
  const stateRoot =
    opts.stateRoot ?? process.env.AI_ORCHESTRATOR_STATE_ROOT ?? path.join(os.homedir(), '.local', 'state', 'ai-impl');
  const projectsRootOverride = opts.claudeProjectsRoot ?? process.env.AI_ORCHESTRATOR_CLAUDE_PROJECTS_ROOT ?? null;
  const currentBaseEnv = (): NodeJS.ProcessEnv =>
    typeof opts.baseEnv === 'function' ? opts.baseEnv() : (opts.baseEnv ?? process.env);
  const readSubscriptions = async (): Promise<Subscription[]> => (await settingsStore.read()).subscriptions;
  const sessionProjectsRoot = async (coordinator: Team['coordinator']): Promise<string | null> => {
    return coordinator.backend === 'claude' ? projectsRootOverride : null;
  };
  const sessionStore = await SessionStore.open(opts.dataDir);

  let sessionManager!: SessionManager;
  const permissionBroker = new PermissionBroker({
    settingsStore,
    protectedNames: await readProtectedNames(aiHome),
    getSessionContext: (id) => sessionManager.getSessionContext(id),
    logAppEvent: (id, kind, payload) => sessionManager.recordExternalEvent(id, kind, payload),
    onStatusChange: (id, status) => sessionManager.handlePermissionStatus(id, status),
    onEvent: (event) => sessionManager.emitExternalEvent(event),
  });
  const cliRunnerContext = { stateRoot, aiHome, rootsFile, dataDir: canonicalDataDir, getPath: opts.getPath, getBaseEnv: currentBaseEnv };
  const runImpl = createImplRunner(cliRunnerContext);
  const cliRoutesContext: CliRoutesContext = {
    runImpl: (args, options) => runImpl(args, { timeoutMs: 30_000, ...options }),
    runAi: createAiRunner(cliRunnerContext),
    canonicalDataDir,
    listRepos,
    findRepo,
    readSettings: settingsStore.read,
    firstLaunch,
    getBaseEnv: currentBaseEnv,
    getPath: opts.getPath ?? loginPath,
    getPort: () => boundPort,
  };
  const stageReader = new StageReader({ stateRoot, aiHome, runImpl });
  const runWorkspaceAction = createWorkspaceActions(runImpl, stageReader.stateRoot);
  const stageWatcher = new StageWatcher({
    reader: stageReader,
    ownershipLogPath: path.join(opts.dataDir, 'stage-owners.jsonl'),
    onLink: (id, link) => sessionManager.recordExternalEvent(id, 'stage.linked', { ...link }),
    onUpdate: (event) => sessionManager.emitExternalEvent(event),
  });
  await stageWatcher.loadOwnership(new Set((await sessionStore.list()).map((meta) => meta.id)));
  const planWatcher = new PlanWatcher({
    onUpdate: (event) => sessionManager.emitExternalEvent(event),
  });
  sessionManager = new SessionManager({
    store: sessionStore,
    aiHome,
    getPath: opts.getPath,
    getRoots: loadRoots,
    baseEnv: () => ({
      ...currentBaseEnv(),
      AI_ORCHESTRATOR_ROOTS_FILE: rootsFile,
      AI_ORCHESTRATOR_DATA_DIR: canonicalDataDir,
    }),
    getSubscriptions: readSubscriptions,
    permissionBroker,
    stageWatcher,
    planWatcher,
  });
  const quotaImplBin = opts.quotaImplBin ?? process.env.AI_ORCHESTRATOR_QUOTA_IMPL_BIN;
  const quotaService = new QuotaService({
    aiHome,
    stateDir: stateRoot,
    ...(quotaImplBin ? { implBin: quotaImplBin } : {}),
    getPath: opts.getPath,
    baseEnv: opts.baseEnv,
    getSubscriptions: readSubscriptions,
    onUpdate: (quota) => sessionManager.emitExternalEvent({ type: 'quota.updated', quota }),
  });

  let updating = false;

  async function readSessionStage(meta: SessionMeta, stageId: string): Promise<StageView | null> {
    const owner = stageWatcher.getSessionId(stageId);
    if (owner) {
      return stageWatcher.readForSession(meta.id, meta.checkout.path, meta.team, stageId);
    }
    const references = await sessionManager.getStageReferences(meta.id);
    const link = references.find((entry) => entry.stageId === stageId);
    return link
      ? stageWatcher.restoreStage(meta.id, meta.checkout.path, meta.team, link, link.fromOutput, Date.parse(link.startedAt))
      : null;
  }

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/update-status', (_req, res) => {
    res.json({ updating });
  });

  app.get('/api/quota', (_req, res) => {
    void quotaService.start();
    res.json(quotaService.current());
  });

  app.get('/api/sessions', async (_req, res) => {
    const sessions = await sessionStore.list();
    res.json(sessions);
  });

  app.get('/api/sessions/:id/events', async (req, res) => {
    const id = req.params.id;
    if (typeof id !== 'string') {
      res.status(400).json({ error: 'Invalid session id' });
      return;
    }

    const after = eventQueryInteger(req.query.after);
    const before = eventQueryInteger(req.query.before);
    const limit = eventQueryInteger(req.query.limit);
    if (after === null) {
      res.status(400).json({ error: 'Invalid after parameter' });
      return;
    }
    if (
      before === null || limit === null ||
      (limit !== undefined && (limit < 1 || limit > 1_000)) ||
      (before !== undefined && (limit === undefined || after !== undefined))
    ) {
      res.status(400).json({ error: 'Invalid event pagination' });
      return;
    }

    const events = limit === undefined
      ? await sessionManager.readEvents(id, after)
      : await sessionManager.readEventPage(id, { after, before, limit });
    if (events === null) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    res.json(events);
  });

  app.get('/api/sessions/:id/attachments/:name', async (req, res) => {
    const id = req.params.id;
    const name = req.params.name;
    if (typeof id !== 'string' || typeof name !== 'string' || !ATTACHMENT_NAME_RE.test(name)) {
      res.status(400).json({ error: 'Invalid attachment request' });
      return;
    }
    let dir: string;
    try {
      dir = sessionStore.attachmentsDir(id);
    } catch {
      res.status(400).json({ error: 'Invalid session id' });
      return;
    }
    const meta = await sessionStore.get(id);
    if (!meta) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    const filePath = path.join(dir, name);
    try {
      const data = await fs.readFile(filePath);
      const ext = path.extname(name).toLowerCase();
      res.setHeader('Content-Type', ATTACHMENT_CONTENT_TYPES[ext] ?? 'application/octet-stream');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
      res.send(data);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        res.status(404).json({ error: 'Attachment not found' });
        return;
      }
      throw err;
    }
  });

  app.get('/api/sessions/:id/activity', async (req, res) => {
    const id = req.params.id;
    if (typeof id !== 'string') {
      res.status(400).json({ error: 'Invalid session id' });
      return;
    }

    const meta = await sessionStore.get(id);
    if (!meta) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }

    const references = new Map((await sessionManager.getStageReferences(id)).map((link) => [link.stageId, link]));
    for (const link of stageWatcher.getStageLinksForSession(id)) {
      if (!references.has(link.stageId)) {
        references.set(link.stageId, { ...link, fromOutput: true, startedAt: meta.createdAt });
      }
    }
    const projectsRoot = await sessionProjectsRoot(meta.team.coordinator);
    const subagentRuns = projectsRoot ? readSubagentRuns({
      checkoutPath: meta.checkout.path,
      acpSessionId: meta.acpSessionId,
      projectsRoot,
      stateRoot,
    }) : [];
    const planRead = readPlan(sessionStore.planPath(id));
    const stages: StageView[] = [];
    for (const link of references.values()) {
      const stage = await stageWatcher.restoreStage(
        id, meta.checkout.path, meta.team, link, link.fromOutput, Date.parse(link.startedAt),
      );
      if (stage) stages.push(stage);
    }
    const [subagents, plan] = await Promise.all([subagentRuns, planRead]);
    const activity = await sessionManager.readActivity(id, stages, subagents, meta.team, plan);
    if (!activity) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    res.json(activity);
  });

  app.get('/api/sessions/:id/worktree-status', async (req, res) => {
    const id = req.params.id;
    if (typeof id !== 'string') {
      res.status(400).json({ error: 'Invalid session id' });
      return;
    }

    const meta = await sessionStore.get(id);
    if (!meta) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }

    res.json(await sessionManager.getWorktreeStatus(id));
  });

  app.post('/api/sessions/:id/merge-preview', async (req, res) => {
    const id = req.params.id;
    if (typeof id !== 'string') {
      res.status(400).json({ error: 'Invalid session id' });
      return;
    }
    if (!(await sessionStore.get(id))) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    res.json(await sessionManager.previewMergeWorktree(id));
  });

  app.get('/api/sessions/:id/files', async (req, res) => {
    const id = req.params.id;
    if (typeof id !== 'string') {
      res.status(400).json({ error: 'Invalid session id' });
      return;
    }

    const meta = await sessionStore.get(id);
    if (!meta) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }

    const query = typeof req.query.q === 'string' ? req.query.q : '';
    const resolvePath = opts.getPath ?? loginPath;
    const baseEnv = typeof opts.baseEnv === 'function' ? opts.baseEnv() : (opts.baseEnv ?? process.env);

    try {
      const resolvedPath = await resolvePath();
      const { stdout } = await execFileAsync(
        'git',
        [
          '-C',
          meta.checkout.path,
          '-c',
          'core.fsmonitor=false',
          '-c',
          'core.hooksPath=/dev/null',
          'ls-files',
          '-z',
        ],
        {
          shell: false,
          env: { ...baseEnv, PATH: resolvedPath },
          timeout: GIT_LS_FILES_TIMEOUT_MS,
          maxBuffer: GIT_LS_FILES_MAX_BUFFER,
        },
      );
      const files = stdout.split('\0').filter((entry) => entry.length > 0);
      res.json(filterSessionFiles(files, query));
    } catch {
      res.json([]);
    }
  });

  app.get('/api/stages/:id', async (req, res) => {
    const id = req.params.id;
    if (typeof id !== 'string' || !isValidStageId(id)) {
      res.status(400).json({ error: 'Invalid stage id' });
      return;
    }

    const requestedSession = typeof req.query.sessionId === 'string' ? req.query.sessionId : null;
    const owner = stageWatcher.getSessionId(id);
    const sessionId = requestedSession || owner;
    const meta = sessionId ? await sessionStore.get(sessionId) : null;
    const view = !requestedSession
      ? await stageReader.read(id, meta?.team ?? null)
      : meta && await readSessionStage(meta, id);
    if (!view) {
      res.status(404).json({ error: 'Stage not found' });
      return;
    }
    res.json(view);
  });

  app.get('/api/sessions/:id/stages/:stageId/logs', async (req, res) => {
    if (!isAllowedOrigin(req.headers.origin, boundPort)) {
      res.status(403).json({ error: 'forbidden origin' });
      return;
    }
    const { id, stageId } = req.params;
    const query = req.query.round;
    const round = typeof query === 'string' && /^[1-9]\d*$/.test(query) ? Number(query) : NaN;
    if (typeof id !== 'string' || typeof stageId !== 'string' || !isValidStageId(stageId) || !Number.isSafeInteger(round)) {
      res.status(400).json({ error: 'Invalid stage or round.' });
      return;
    }
    const meta = await sessionStore.get(id);
    const stage = meta && await isReadableLogRound(stageReader.stateRoot, stageId, round)
      ? await readSessionStage(meta, stageId)
      : null;
    if (!meta || !stage || !stage.rounds.some(({ n }) => n === round)) {
      res.status(404).json({ error: 'Stage or round not found.' });
      return;
    }
    if (res.destroyed || closed) return;

    const latest = stage.rounds.at(-1);
    const following = latest?.n === round && latest.status === 'running';
    const args = ['logs', stageId, '--round', String(round), '--repo', meta.checkout.path];
    if (following) args.push('--follow');

    const controller = new AbortController();
    const abort = () => controller.abort();
    const unsubscribe = bus.on('server.closing', () => res.destroy());
    res.once('close', abort);
    res.set({ 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' });
    const write = (event: StageLogEvent) => res.write(`${JSON.stringify(event)}\n`);
    try {
      write({ type: 'start', following });
      const result = await runImpl.stream(args, {
        cwd: meta.checkout.path,
        timeoutMs: following ? STAGE_LOG_FOLLOW_TIMEOUT_MS : undefined,
        signal: controller.signal,
        onOutput: (type, chunk) => { write({ type, text: chunk }); },
      });
      if (!controller.signal.aborted) {
        const error = result.error ?? (result.code === 0 ? null : `impl logs exited with code ${result.code}.`);
        write({ type: 'end', error });
        res.end();
      }
    } finally {
      unsubscribe();
      res.off('close', abort);
    }
  });

  app.post('/api/sessions/:id/stages/:stageId/workspace', async (req, res) => {
    if (!isAllowedOrigin(req.headers.origin, boundPort)) {
      res.status(403).json({ error: 'forbidden origin' });
      return;
    }
    const { id, stageId } = req.params;
    const request = parseWorkspaceRequest(req.body);
    if (typeof id !== 'string' || typeof stageId !== 'string' || !isValidStageId(stageId) || !request) {
      res.status(400).json({ error: 'Invalid workspace action or confirmation.' });
      return;
    }
    const meta = await sessionStore.get(id);
    const owner = stageWatcher.getSessionId(stageId);
    if (!meta || (owner ? owner !== id : !await readSessionStage(meta, stageId))) {
      res.status(404).json({ error: 'Stage not found' });
      return;
    }
    const result = await runWorkspaceAction({
      id: stageId,
      checkout: meta.checkout.path,
      read: () => stageWatcher.readForSession(id, meta.checkout.path, meta.team, stageId),
      refresh: () => stageWatcher.refreshStage(id, stageId),
    }, request);
    res.status(result.status).json(result.body);
  });

  app.get('/api/stages/:id/patch', async (req, res) => {
    const id = req.params.id;
    if (typeof id !== 'string' || !isValidStageId(id)) {
      res.status(400).json({ error: 'Invalid stage id' });
      return;
    }

    const stageDir = path.join(stateRoot, id);
    try {
      const stat = await fs.stat(stageDir);
      if (!stat.isDirectory()) {
        res.status(404).json({ error: 'Stage not found' });
        return;
      }
    } catch {
      res.status(404).json({ error: 'Stage not found' });
      return;
    }

    let raw = '';
    try {
      raw = await fs.readFile(path.join(stageDir, 'changes.patch'), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }

    res.json({
      stageId: id,
      raw,
      files: parsePatch(raw),
    });
  });

  app.get('/api/catalog', async (_req, res) => {
    if (!aiHome) {
      res.status(503).json({ error: 'ai-orchestrator home not found; run install.sh' });
      return;
    }
    const catalog = await loadCatalog(aiHome);
    res.json(catalog);
  });

  registerRepoRoutes(app, {
    rootsFile, homeDir: rootsHome, listRepos, loadRoots,
    isDiscoveredRepo: async (repo) => (await findRepo(repo))?.isGitRepo === true,
    chooseFolder: opts.chooseFolder,
    getPort: () => boundPort,
    getGitEnv: async () => ({ ...currentBaseEnv(), PATH: await (opts.getPath ?? loginPath)() }),
  });

  registerCliRoutes(app, cliRoutesContext);

  app.get('/api/subscriptions/:id/preflight', async (req, res) => {
    const sub = (await readSubscriptions()).find((s) => s.id === req.params.id);
    if (!sub) {
      res.status(404).json({ error: 'Subscription not found' });
      return;
    }
    if (!isCoordinatorSubscription(sub)) {
      res.status(400).json({ error: 'Preflight runs only for coordinator subscriptions' });
      return;
    }
    const result = await preflight(sub, {
      getPath: opts.getPath,
      baseEnv: currentBaseEnv(),
    });
    res.json(result);
  });

  app.get('/api/settings', async (_req, res) => {
    const settings = await settingsStore.read();
    const corruptSettingsBackup = settingsStore.corruptBackupPath();
    res.json(corruptSettingsBackup ? { ...settings, corruptSettingsBackup } : settings);
  });

  app.put('/api/settings', async (req, res) => {
    try {
      const before = await settingsStore.read();
      const updated = await settingsStore.update(req.body);
      cachedNotifications = updated.notifications;
      if (JSON.stringify(before.subscriptions) !== JSON.stringify(updated.subscriptions)) {
        void quotaService.refresh();
      }
      res.json(updated);
    } catch (err) {
      if (err instanceof InvalidSettingsError) {
        res.status(400).json({ error: err.message });
        return;
      }
      throw err;
    }
  });

  app.post('/api/notifications/test', async (_req, res) => {
    if (closed) {
      res.status(503).json({ error: 'The app server is shutting down.' });
      return;
    }
    if (!opts.sendTestNotification) {
      res.status(503).json({ error: 'Open the ai-orchestrator desktop app to test notifications.' });
      return;
    }
    await opts.sendTestNotification(createTestNotification(cachedNotifications));
    res.status(200).json({ ok: true });
  });

  app.post('/api/open-file', async (req, res) => {
    if (!isRecord(req.body) || typeof req.body.url !== 'string') {
      res.status(400).json({ error: 'Invalid file URL' });
      return;
    }
    const filePath = resolveFileUrlPath(req.body.url);
    if (!filePath) {
      res.status(400).json({ error: 'Invalid or unsupported file URL' });
      return;
    }
    const target = await inspectLocalPath(filePath);
    if (!target) {
      res.status(404).json({ error: `File not found: ${filePath}` });
      return;
    }
    try {
      if (localFileAction(target) === 'reveal') {
        await (opts.revealFile ?? revealLocalFile)(target.realPath);
        res.status(200).json({ ok: true, revealed: true });
        return;
      }
      await (opts.openFile ?? openLocalFile)(target.realPath);
      res.status(200).json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to open file' });
    }
  });

  const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
    const status =
      typeof err === 'object' && err !== null && 'status' in err && typeof err.status === 'number'
        ? err.status
        : 500;
    const message = err instanceof Error ? err.message : 'internal error';
    res.status(status).json({ error: message });
  };
  app.use(errorHandler);

  const routeCommand = async (cmd: ClientCommand): Promise<void> => {
    switch (cmd.type) {
      case 'session.create':
        await sessionManager.create(
          {
            repo: cmd.repo,
            choice: cmd.choice,
            team: cmd.team,
            prompt: cmd.prompt,
            ...(cmd.attachments ? { attachments: cmd.attachments } : {}),
          },
          cmd.requestId,
        );
        return;
      case 'session.open':
        await sessionManager.open(cmd.sessionId);
        return;
      case 'session.prompt':
        await sessionManager.prompt(cmd.sessionId, cmd.text, cmd.attachments, cmd.requestId);
        return;
      case 'session.cancel':
        await sessionManager.cancel(cmd.sessionId);
        return;
      case 'session.close':
        await sessionManager.close(cmd.sessionId);
        return;
      case 'session.setMode':
        await sessionManager.setMode(cmd.sessionId, cmd.mode);
        return;
      case 'permission.answer':
        await sessionManager.answerPermission(
          cmd.sessionId,
          cmd.permissionId,
          cmd.optionId,
          cmd.alwaysAllow ?? false,
        );
        return;
      case 'worktree.merge':
        await sessionManager.mergeWorktree(cmd.sessionId, cmd.previewId, cmd.requestId);
        return;
      case 'worktree.remove':
        await sessionManager.removeWorktree(cmd.sessionId, cmd.requestId);
        return;
      case 'session.markDone':
        await sessionManager.markDone(
          cmd.sessionId,
          {
            removeWorktree: cmd.removeWorktree,
            ...(cmd.force !== undefined ? { force: cmd.force } : {}),
          },
          cmd.requestId,
        );
        return;
      case 'session.reopen':
        await sessionManager.reopen(cmd.sessionId, cmd.requestId);
        return;
      case 'session.rename':
        await sessionManager.rename(cmd.sessionId, cmd.title, cmd.requestId);
        return;
      case 'session.delete':
        await sessionManager.delete(
          cmd.sessionId,
          {
            removeWorktree: cmd.removeWorktree,
            ...(cmd.force !== undefined ? { force: cmd.force } : {}),
          },
          cmd.requestId,
        );
        return;
    }
  };

  const activeCommands = new Set<Promise<void>>();
  const handleCommand = (cmd: ClientCommand): Promise<void> => {
    if (closed) return Promise.reject(new Error('App server is shutting down'));
    const result = routeCommand(cmd);
    activeCommands.add(result);
    return result.finally(() => { activeCommands.delete(result); });
  };

  const httpServer = http.createServer(app);
  const wsHub = attachWebSocketServer(httpServer, {
    token,
    getPort: () => boundPort,
    onCommand: handleCommand,
  });

  const quotaRefreshedStages = new Set<string>();
  const existingSessions = await sessionStore.list();
  const notificationTracker = createNotificationTracker(existingSessions);

  const emitNotificationForEvent = (event: ServerEvent): void => {
    if (closed) {
      return;
    }
    const payload = notificationTracker.evaluate(event, cachedNotifications);
    if (payload) {
      bus.emit('notify', payload);
    }
  };

  const runningStages = new Map<string, Map<string, string>>();
  const unsubscribeStages = sessionManager.subscribe((event) => {
    if (event.type !== 'stage.updated') {
      return;
    }
    const stages = runningStages.get(event.sessionId) ?? new Map<string, string>();
    if (event.stage.status === 'running') {
      stages.set(event.stageId, event.stage.title || event.stageId);
    } else {
      stages.delete(event.stageId);
    }
    runningStages.set(event.sessionId, stages);
  });

  const unsubscribeManager = sessionManager.subscribe((event) => {
    wsHub.broadcast(event);
    emitNotificationForEvent(event);
    if (event.type === 'stage.updated' && !event.historical) {
      const key = finalStageKey(event.stage);
      if (key !== null && !quotaRefreshedStages.has(key)) {
        quotaRefreshedStages.add(key);
        void quotaService.refresh();
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      httpServer.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      httpServer.off('error', onError);
      const addr = httpServer.address();
      if (addr && typeof addr === 'object') {
        boundPort = addr.port;
      }
      resolve();
    };
    httpServer.once('error', onError);
    httpServer.once('listening', onListening);
    httpServer.listen(opts.port ?? 0, '127.0.0.1');
  });

  const url = `http://127.0.0.1:${boundPort}/#token=${token}`;
  bus.emit('server.ready', { port: boundPort });

  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    bus.emit('server.closing', undefined);
    stageWatcher.close();
    planWatcher.close();
    quotaService.close();
    try {
      await sessionManager.closeAll(async () => { await Promise.allSettled(activeCommands); });
      unsubscribeManager();
      unsubscribeStages();
      await wsHub.close();
      httpServer.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        httpServer.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
      });
    } finally {
      await serverLock.release();
    }
  };

  return {
    port: boundPort,
    token,
    url,
    aiHome,
    close,
    bus,
    setUpdating(next: boolean): void {
      updating = next;
      if (!closed) {
        wsHub.broadcast({ type: 'update.status', updating: next });
      }
    },
    getActiveSessionCount(): number {
      return notificationTracker.getActiveSessionCount();
    },
    getRunningSessions(): RunningSessionSummary[] {
      return sessionManager.listLiveSessions().map((meta) => ({
        title: meta.title,
        stages: [...(runningStages.get(meta.id)?.values() ?? [])],
      }));
    },
  };
}
