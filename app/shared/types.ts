export const BACKENDS = ['claude', 'opencode', 'agy', 'deepseek', 'codex'] as const;
export const COORDINATOR_BACKENDS = ['claude', 'agy', 'codex'] as const;
export type Backend = (typeof BACKENDS)[number];
export type CoordinatorBackend = (typeof COORDINATOR_BACKENDS)[number];

export const ACTIVE_BACKENDS = ['codex', 'opencode', 'agy', 'deepseek'] as const;
export const ACTIVE_COORDINATORS = ['codex', 'agy'] as const;
export type ActiveBackend = (typeof ACTIVE_BACKENDS)[number];
export type ActiveCoordinator = (typeof ACTIVE_COORDINATORS)[number];

export function isActiveBackend(value: unknown): value is ActiveBackend {
  return typeof value === 'string' && (ACTIVE_BACKENDS as readonly string[]).includes(value);
}

export function isActiveCoordinator(value: unknown): value is ActiveCoordinator {
  return typeof value === 'string' && (ACTIVE_COORDINATORS as readonly string[]).includes(value);
}

export function assertActiveTeam(team: Team): void {
  if (!isActiveCoordinator(team.coordinator.backend) || team.implementers.some((entry) => !isActiveBackend(entry.backend))) {
    throw new Error('This release supports Codex and Antigravity coordinators and Codex, Antigravity, OpenCode, and DeepSeek implementers.');
  }
}

export function isCoordinatorBackend(value: unknown): value is CoordinatorBackend {
  return typeof value === 'string' && (COORDINATOR_BACKENDS as readonly string[]).includes(value);
}

export type CoordinatorMode = 'auto' | 'accept-edits' | 'default' | 'plan';
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export const COORDINATOR_MODES: readonly CoordinatorMode[] = ['auto', 'accept-edits', 'default', 'plan'];

const COORDINATOR_MODE_SET = new Set<string>(COORDINATOR_MODES);

export function isCoordinatorMode(value: unknown): value is CoordinatorMode {
  return typeof value === 'string' && COORDINATOR_MODE_SET.has(value);
}

export interface Team {
  coordinator: {
    backend: CoordinatorBackend;
    model: string;
    effort: Effort;
    mode: CoordinatorMode;
    subscriptionId?: string;
  };
  implementers: Array<{ backend: Backend; maxEffort: Effort | null; allowFixed?: boolean; subscriptionId?: string }>;
}

export const SESSION_PROFILE_NAME_LIMIT = 60;

export interface SessionProfile {
  name: string;
  coordinator: Team['coordinator'] & { subscriptionId: string };
  implementers?: Team['implementers'];
}

export interface Subscription {
  id: string;
  name: string;
  backend: Backend;
  enabled: boolean;
  isDefault: boolean;
  configDir: string | null;
  preLaunchCommand: string | null;
  keychainService?: string | null;
  env: Record<string, string>;
  models: string[] | null;
  showQuota: boolean;
}

export type Checkout =
  | { kind: 'current'; path: string; branch: string }
  | { kind: 'worktree'; path: string; branch: string; base: string; repo: string };

export type CheckoutChoice =
  | { kind: 'current' }
  | { kind: 'worktree'; slug?: string };

export interface RepoInfo {
  path: string;
  name: string;
  branch: string;
  dirty: number;
  root: string;
  worktreeAllowed?: boolean;
  isGitRepo?: boolean;
}

export type PreflightResult =
  | { ok: true }
  | { ok: false; problem: string; fix?: string };

export type SessionStatus = 'starting' | 'running' | 'waiting' | 'idle' | 'disconnected' | 'error';

export interface SessionMeta {
  id: string;
  title: string;
  manualTitle?: true;
  promptPreview?: string;
  repo: string;
  checkout: Checkout;
  team: Team;
  mode: CoordinatorMode;
  acpSessionId: string | null;
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
  doneAt: string | null;
}

export interface SessionActionPref {
  removeWorktree: boolean;
}

export interface SessionActionPrefs {
  markDone?: SessionActionPref;
  delete?: SessionActionPref;
}

export interface WorktreeStatus {
  isWorktree: boolean;
  exists: boolean;
  dirty: boolean;
  unmerged: boolean;
  dirtyFiles: string[];
  unmergedCommits: number;
  /** Exact count for an existing checkout. The removal guard also uses a conservative fallback count. */
  checkoutUnmergedCommits?: number;
}

export type AttachmentKind = 'image' | 'text' | 'file';

export interface PromptAttachmentInput {
  name: string;
  mimeType: string;
  size: number;
  dataBase64?: string;
  path?: string;
}

export interface AttachmentRef {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  kind: AttachmentKind;
  storedName: string;
  copiedToCheckout?: string;
}

export interface EventPage {
  epoch: string;
  events: LoggedEvent[];
  latestSeq: number;
  hasOlder: boolean;
  hasNewer: boolean;
}

export interface LoggedEvent {
  seq: number;
  at: string;
  dir: 'in' | 'out' | 'app';
  kind: string;
  payload: unknown;
}

export interface AgyQuotaRow {
  group: string;
  bucket: string;
  leftPct: number | null;
  reset: string | null;
  disabled: boolean;
}

export interface ClaudeQuotaRow {
  key: string;
  label: string;
  leftPct: number | null;
  reset: string | null;
}

export interface ProviderQuotaAccount {
  subscriptionId: string;
  name: string;
  rows: ClaudeQuotaRow[];
  error: string | null;
}

export type ClaudeQuotaAccount = ProviderQuotaAccount;

export interface QuotaShow {
  agy: boolean;
  opencode: boolean;
  deepseek: boolean;
}

export interface QuotaView {
  codex?: ProviderQuotaAccount[];
  opencode?: ProviderQuotaAccount[];
  agy: AgyQuotaRow[];
  agyError: string | null;
  claude: ClaudeQuotaAccount[];
  show: QuotaShow;
  opencodeMonthUsd: number | null;
  opencodeLimitHitAt: string | null;
  checkedAt: string;
}

export type PermissionRuleKind = 'execute' | 'edit' | 'other';

export interface PermissionRule {
  id: string;
  repo: string;
  kind: PermissionRuleKind;
  pattern: string;
  createdAt: string;
}

export type ActivePermissionRuleKind = Exclude<PermissionRuleKind, 'other'>;

// Reject chaining, background jobs, pipes, expansion, escapes, redirects and newlines.
export const UNSAFE_SHELL_RE = /[;&|$`\\<>\r\n]/;
// Match a leading shell variable assignment such as FOO=1.
export const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
// Split command strings on whitespace runs.
export const WHITESPACE_RE = /\s+/;
// Match a capitalized bare prose word that indicates a display title rather than a CLI program.
const TITLE_WORD_RE = /^[A-Z]/;

export const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);
const NETWORK_TITLE_PROTOCOLS = new Set([
  'http', 'https', 'socks', 'socks4', 'socks5', 'socks5tcp', 'socks5udp', 'tcp', 'udp', 'ws', 'wss',
]);

function isGitProgramName(word: string): boolean {
  const idx = word.lastIndexOf('/');
  return (idx >= 0 ? word.slice(idx + 1) : word) === 'git';
}

export function isActiveExecutePattern(pattern: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed || UNSAFE_SHELL_RE.test(trimmed)) {
    return false;
  }
  const words = trimmed.split(WHITESPACE_RE).filter((word) => word.length > 0);
  const first = words[0];
  if (first === undefined) {
    return false;
  }
  if (!ENV_ASSIGNMENT_RE.test(first) && !first.includes('/') && TITLE_WORD_RE.test(first)) {
    return false;
  }
  if (words[1] === 'network' && NETWORK_TITLE_PROTOCOLS.has(first.toLowerCase())) {
    return false;
  }
  if (isGitProgramName(first)) {
    let index = 1;
    while (index < words.length && words[index]!.startsWith('-')) {
      index += GIT_VALUE_OPTIONS.has(words[index]!) ? 2 : 1;
    }
    return index < words.length;
  }
  return true;
}

export function isActivePermissionRule<T extends { kind: PermissionRuleKind; pattern: string }>(
  rule: T,
): rule is T & { kind: ActivePermissionRuleKind } {
  if (rule.kind === 'edit') {
    return rule.pattern.trim().length > 0;
  }
  if (rule.kind === 'execute') {
    return isActiveExecutePattern(rule.pattern);
  }
  return false;
}

export function agentOffersAllowAlways(options: ReadonlyArray<{ kind: string }>): boolean {
  return options.some((option) => option.kind === 'allow_always');
}

export type Theme = 'dark' | 'light';

export type NotificationWhen = 'unfocused' | 'inactive-session' | 'always';
export type NotificationKind = keyof NotificationEvents | 'test';

export interface NotificationEvents {
  permission: boolean;
  turnFinished: boolean;
  turnError: boolean;
  stageFinished: boolean;
  stageNeedsYou: boolean;
}

export interface NotificationSettings {
  enabled: boolean;
  when: NotificationWhen;
  sound: boolean;
  events: NotificationEvents;
}

export interface NotificationSettingsPatch {
  enabled?: boolean;
  when?: NotificationWhen;
  sound?: boolean;
  events?: Partial<NotificationEvents>;
}

export interface Settings {
  lastTeam: Team | null;
  lastRepo: string | null;
  teamPickerFolded: boolean;
  theme: Theme;
  permissionRules: PermissionRule[];
  leftPanelWidth: number;
  rightPanelWidth: number;
  sessionActionPrefs: SessionActionPrefs;
  doneGroupFolded: Record<string, boolean>;
  notifications: NotificationSettings;
  subscriptions: Subscription[];
  lastTeamByRepo: Record<string, Team>;
  sessionProfiles: Record<string, SessionProfile>;
  setupCheckAcknowledged?: boolean;
}

export type SettingsPatch = Omit<Partial<Settings>, 'notifications' | 'lastTeamByRepo' | 'sessionProfiles'> & {
  notifications?: NotificationSettingsPatch;
  lastTeamByRepo?: Record<string, Team | null>;
  sessionProfiles?: Record<string, SessionProfile | null>;
};

export function defaultNotificationSettings(): NotificationSettings {
  return {
    enabled: true,
    when: 'inactive-session',
    sound: true,
    events: {
      permission: true,
      turnFinished: true,
      turnError: true,
      stageFinished: false,
      stageNeedsYou: true,
    },
  };
}

export const ROUND_STATUSES = ['running', 'ok', 'failed', 'quota', 'foreign', 'interrupted'] as const;
export const STAGE_STATUSES = [...ROUND_STATUSES, 'not ready', 'kept', 'discarded'] as const;
export type StageStatus = (typeof STAGE_STATUSES)[number];
export type RoundStatus = (typeof ROUND_STATUSES)[number];
export type CostBasis = 'estimate_go_cap' | 'estimate_deepseek_peak' | 'api_equivalent_not_billed';
export type ActivityCostBasis = CostBasis | 'coordinator_reported';

export interface FileChange {
  path: string;
  added: number;
  removed: number;
  status: 'added' | 'modified' | 'deleted';
  round: number | null;
}

export interface RoundEffort {
  requested: Effort;
  applied: Effort | null;
  limit?: Effort | null; // Named records may omit this when the recorded limit is unavailable.
  clamped: boolean;
}

export interface RoundView {
  n: number;
  backend: Backend;
  subscriptionId?: string;
  accountName?: string;
  model: string;
  effort: RoundEffort;
  overLimit: boolean;
  score: number | null;
  status: RoundStatus;
  costUsd: number | null;
  tokens: string | null;
  startedAt: string | null;
  endedAt: string | null;
  fallbacks: string[];
  notes?: string[];
  disposition?: string | null;
  resolved?: string | null;
  resolvedAt?: string;
  files?: FileChange[];
  providerStatus?: string | null;
  actualModels?: string | null;
  costBasis?: CostBasis | null;
  costLowerBound?: boolean;
  sessionId?: string | null;
}

export interface SkippedPick {
  backend: string;
  subscriptionId?: string;
  accountName?: string;
  model: string;
  reason: string;
  detail?: string | null;
}

export interface StageView {
  id: string;
  repo: string;
  title: string;
  updatedAt?: string | null;
  task: string | null;
  rounds: RoundView[];
  skipped: SkippedPick[];
  status: StageStatus;
  reason: string | null;
  files: FileChange[];
  exitCode?: number | null;
  published?: boolean | null;
  disposition?: string | null;
  resolved?: string | null;
  providerStatus?: string | null;
  workspaceKept?: boolean;
  workspaceState?: string | null;
  nextAction?: string | null;
}

export function stageIsApplied(stage: StageView): boolean {
  const lastRound = stage.rounds.at(-1);
  const disposition = stage.disposition ?? lastRound?.disposition;
  const resolved = stage.resolved ?? lastRound?.resolved;
  if (
    stage.status !== 'ok' || stage.workspaceKept ||
    stage.reason === 'workspace_kept' || stage.reason === 'workspace_discarded' ||
    resolved === 'workspace discard' || (disposition && disposition !== 'published')
  ) {
    return false;
  }
  return stage.published === true || (stage.published == null && (stage.exitCode == null || stage.exitCode === 0));
}

export type DiffLineKind = 'context' | 'add' | 'del';

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
}

export interface FileDiff {
  path: string;
  oldPath: string | null;
  status: 'added' | 'modified' | 'deleted';
  added: number;
  removed: number;
  binary: boolean;
  hunks: DiffHunk[];
}

export interface StagePatchResponse {
  stageId: string;
  raw: string;
  files: FileDiff[];
}

export type ActorId = 'user' | 'coordinator' | Backend | { subagent: string };

export interface ActorSummary {
  actor: ActorId;
  label: string;
  counts: Record<string, number>;
  costUsd: number | null;
  costBasis?: ActivityCostBasis | null;
  costLowerBound?: boolean;
}

export type TimelineEntryKind =
  | 'session'
  | 'message'
  | 'plan'
  | 'stage'
  | 'round'
  | 'fallback'
  | 'subagent'
  | 'permission'
  | 'status';

export interface TimelineEntry {
  at: string;
  actor: ActorId;
  kind: TimelineEntryKind;
  title: string;
  detail: string | null;
  tone?: 'neutral' | 'ok' | 'warn' | 'err';
}

export interface ActivityFileChange extends FileChange {
  actor: ActorId;
  actorLabel: string;
  stageId: string | null;
  applied: boolean;
  changedAt?: string | null;
  notAppliedReason?: FileNotAppliedReason;
}

export type FileNotAppliedReason = 'kept' | 'refused' | 'foreign' | 'discarded' | 'quota' | 'interrupted' | 'running' | 'failed' | 'unconfirmed';

export interface CostLine {
  backend: Backend;
  label: string;
  costUsd: number | null;
  tokens: string | null;
  rounds: number;
  basis?: ActivityCostBasis | null;
  lowerBound?: boolean;
}

export interface CoordinatorTurn {
  startedAt: string;
  endedAt: string | null;
  tokens: number | null;
  costUsd: number | null;
}

export interface SubagentRun {
  id: string;
  type: string;
  model: string | null;
  effort: string | null;
  requestedEffort: string | null;
  startedAt: string | null;
}

export interface PlanTask {
  id: string;
  title: string;
  done: boolean;
}

export interface PlanView {
  tasks: PlanTask[];
  updatedAt: string | null;
}

export interface Activity {
  actors: ActorSummary[];
  timeline: TimelineEntry[];
  files: ActivityFileChange[];
  cost: CostLine[];
  coordinatorTurns: CoordinatorTurn[];
  warnings: string[];
  subagents: SubagentRun[];
  stages: StageView[];
  plan: PlanView | null;
}

const IMPL_EXIT_MESSAGES: Record<number, string> = {
  2: 'Usage or tooling problem',
  3: 'Repo not allowed',
  4: 'Credentials missing',
  5: 'Child failed',
  6: "A model not the backend's ran",
  7: 'Lock held',
  8: 'Backend not in the chain',
  9: 'Every pick out of quota, or a private workspace kept',
};

export function implExitText(code: number): string {
  if (code === 0) {
    return 'ok';
  }
  return IMPL_EXIT_MESSAGES[code] ?? `impl exited with status ${code}`;
}
