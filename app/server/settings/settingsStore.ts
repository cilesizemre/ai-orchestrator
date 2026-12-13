import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ImplementerRouteError, parseTeamImplementers } from '../../shared/implementerRoutes.js';
import { isValidPanelWidth, PANEL_LIMITS, type PanelSide } from '../../shared/layout.js';
import { isSubscriptionId } from '../../shared/subscriptions.js';
import { writeFileDurably } from '../durableFile.js';
import { addCodexSubscription, seedSubscriptions } from '../subscriptions/seed.js';
import {
  defaultNotificationSettings,
  isCoordinatorMode,
  isActiveBackend,
  COORDINATOR_BACKENDS,
  SESSION_PROFILE_NAME_LIMIT,
  type Backend,
  type CoordinatorBackend,
  type Effort,
  type NotificationEvents,
  type NotificationSettings,
  type NotificationSettingsPatch,
  type NotificationWhen,
  type PermissionRule,
  type PermissionRuleKind,
  type SessionActionPref,
  type SessionActionPrefs,
  type SessionProfile,
  type Settings,
  type SettingsPatch,
  type Subscription,
  type Team,
  type Theme,
} from '../../shared/types.js';

export { defaultNotificationSettings };
export type {
  NotificationEvents,
  NotificationSettings,
  NotificationSettingsPatch,
  NotificationWhen,
  PermissionRule,
  PermissionRuleKind,
  SessionActionPref,
  SessionActionPrefs,
  Settings,
  SettingsPatch,
  Theme,
};


export interface SettingsStore {
  read(): Promise<Settings>;
  write(settings: Settings): Promise<Settings>;
  update(patch: unknown): Promise<Settings>;
  corruptBackupPath(): string | null;
}

export class InvalidSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidSettingsError';
  }
}

class InvalidImplementerIdentityError extends InvalidSettingsError {}

const SETTINGS_FILE_MODE = 0o600;
const SUBSCRIPTION_SEED_VERSION = 2;
const VALID_COORDINATORS = new Set<CoordinatorBackend>(COORDINATOR_BACKENDS);
const VALID_EFFORTS = new Set<Effort>(['low', 'medium', 'high', 'xhigh', 'max']);
const VALID_RULE_KINDS = new Set<PermissionRuleKind>(['execute', 'edit', 'other']);
const VALID_NOTIFICATION_WHEN = new Set<NotificationWhen>(['unfocused', 'inactive-session', 'always']);
const VALID_NOTIFICATION_KEYS = new Set(['enabled', 'when', 'sound', 'events']);
const VALID_NOTIFICATION_EVENT_KEYS = new Set<keyof NotificationEvents>([
  'permission',
  'turnFinished',
  'turnError',
  'stageFinished',
  'stageNeedsYou',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEffort(value: unknown): value is Effort {
  return typeof value === 'string' && VALID_EFFORTS.has(value as Effort);
}

function isCoordinatorBackend(value: unknown): value is CoordinatorBackend {
  return typeof value === 'string' && VALID_COORDINATORS.has(value as CoordinatorBackend);
}

function parseSubscriptionRef(value: unknown, field: string): { subscriptionId?: string } {
  if (value === undefined) {
    return {};
  }
  if (typeof value !== 'string' || !value) {
    throw new InvalidSettingsError(`Invalid ${field}.subscriptionId`);
  }
  return { subscriptionId: value };
}

function parseCoordinator(value: unknown, field: string, defaultMode?: 'auto'): Team['coordinator'] {
  if (!isRecord(value)) {
    throw new InvalidSettingsError(`Invalid ${field}`);
  }
  const { backend, model, effort, mode, subscriptionId } = value;
  if (!isCoordinatorBackend(backend) || typeof model !== 'string' || !model || !isEffort(effort)) {
    throw new InvalidSettingsError(`Invalid ${field} fields`);
  }
  const resolvedMode = mode === undefined ? defaultMode : mode;
  if (!isCoordinatorMode(resolvedMode)) {
    throw new InvalidSettingsError(`Invalid ${field} fields`);
  }
  return {
    backend,
    model,
    effort,
    mode: resolvedMode,
    ...parseSubscriptionRef(subscriptionId, field),
  };
}

function parseTeam(value: unknown, field = 'lastTeam'): Team {
  if (!isRecord(value)) {
    throw new InvalidSettingsError(`Invalid ${field}`);
  }
  const coordinator = parseCoordinator(value.coordinator, `${field}.coordinator`, 'auto');
  return { coordinator, implementers: parseImplementers(value.implementers, `${field}.implementers`) };
}

function parseImplementers(value: unknown, field: string): Team['implementers'] {
  try {
    return parseTeamImplementers(value);
  } catch (err) {
    if (!(err instanceof ImplementerRouteError)) throw err;
    if (err.reason === 'list') throw new InvalidSettingsError(`Invalid ${field}`);
    if (err.reason === 'duplicate') {
      throw new InvalidImplementerIdentityError(
        field === 'session profile implementers'
          ? `A session profile can only include each implementer once. ${err.message}`
          : err.message,
      );
    }
    if (err.reason === 'subscriptionId') throw new InvalidImplementerIdentityError(err.message);
    throw new InvalidSettingsError(err.message);
  }
}

function parseLastTeamByRepo(value: unknown, base: Record<string, Team>, mode: ParseMode): Record<string, Team> {
  if (!isRecord(value)) {
    if (mode.lenient) {
      mode.onDrop?.({ lastTeamByRepo: value });
      return { ...base };
    }
    throw new InvalidSettingsError('Invalid lastTeamByRepo');
  }
  const teams = new Map(Object.entries(base));
  for (const [repo, entry] of Object.entries(value)) {
    if (entry === null) {
      teams.delete(repo);
      continue;
    }
    const team = parseLeniently(() => parseRepoTeam(repo, entry), mode, { lastTeamByRepo: { [repo]: entry } });
    if (team) {
      teams.set(repo, team);
    }
  }
  return Object.fromEntries(teams);
}

function parseRepoTeam(repo: string, value: unknown): Team {
  if (!repo) {
    throw new InvalidSettingsError('Invalid lastTeamByRepo key');
  }
  return parseTeam(value, 'lastTeamByRepo entry');
}

interface ParseMode {
  lenient: boolean;
  onDrop?: (dropped: unknown) => void;
}

function parseLeniently<T>(parse: () => T, mode: ParseMode, dropped: unknown): T | null {
  if (!mode.lenient) {
    return parse();
  }
  try {
    return parse();
  } catch (err) {
    if (err instanceof InvalidSettingsError) {
      mode.onDrop?.(dropped);
      return null;
    }
    throw err;
  }
}

const SUBSCRIPTION_LIMITS = {
  name: 60,
  configDir: 1024,
  keychainService: 255,
  preLaunchCommand: 2000,
  envKeys: 50,
  envValue: 8192,
};
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LINE_BREAK_PATTERN = /[\r\n]/;
const RESERVED_ENV_KEYS = new Set(['PATH', 'HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDECODE', 'CLAUDE_CODE_OAUTH_TOKEN', 'ELECTRON_RUN_AS_NODE']);
const RESERVED_ENV_PREFIX = 'AI_';

function isReservedEnvKey(key: string): boolean {
  return RESERVED_ENV_KEYS.has(key) || key.startsWith(RESERVED_ENV_PREFIX);
}

function parseSubscriptionId(value: unknown): string {
  if (!isSubscriptionId(value)) {
    throw new InvalidSettingsError('Subscription id must be 1-64 characters of a-z, 0-9 and -');
  }
  return value;
}

function parseSessionProfile(value: unknown): SessionProfile {
  if (!isRecord(value)) {
    throw new InvalidSettingsError('Invalid session profile');
  }
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  if (!name || name.length > SESSION_PROFILE_NAME_LIMIT || LINE_BREAK_PATTERN.test(name)) {
    throw new InvalidSettingsError(`Session profile name must be one line of 1-${SESSION_PROFILE_NAME_LIMIT} characters`);
  }

  const coordinator = parseCoordinator(value.coordinator, 'session profile coordinator');
  if (!isSubscriptionId(coordinator.subscriptionId)) {
    throw new InvalidSettingsError('Invalid subscription id for the session profile');
  }
  const profile: SessionProfile = { name, coordinator: { ...coordinator, subscriptionId: coordinator.subscriptionId } };
  if (value.implementers !== undefined) {
    profile.implementers = parseImplementers(value.implementers, 'session profile implementers');
  }
  return profile;
}

function parseSessionProfiles(
  value: unknown,
  base: Settings['sessionProfiles'],
  mode: ParseMode,
): Settings['sessionProfiles'] {
  if (!isRecord(value)) {
    if (mode.lenient) {
      mode.onDrop?.({ sessionProfiles: value });
      return base;
    }
    throw new InvalidSettingsError('Invalid session profiles');
  }
  const profiles = new Map(Object.entries(base));
  for (const [id, entry] of Object.entries(value)) {
    const result = parseLeniently(() => {
      if (!isSubscriptionId(id)) {
        throw new InvalidSettingsError('Invalid session profile id');
      }
      return { profile: entry === null ? null : parseSessionProfile(entry) };
    }, mode, { sessionProfiles: { [id]: entry } });
    if (result?.profile) {
      profiles.set(id, result.profile);
    } else if (result) {
      profiles.delete(id);
    }
  }
  const names = new Set<string>();
  for (const [id, profile] of profiles) {
    const key = profile.name.toLowerCase();
    if (names.has(key)) {
      if (!mode.lenient) {
        throw new InvalidSettingsError(`A session profile named “${profile.name}” already exists`);
      }
      mode.onDrop?.({ sessionProfiles: { [id]: profile } });
      profiles.delete(id);
    }
    names.add(key);
  }
  return Object.fromEntries(profiles);
}

function parseSubscriptionName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > SUBSCRIPTION_LIMITS.name) {
    throw new InvalidSettingsError(`Subscription name must be 1-${SUBSCRIPTION_LIMITS.name} characters`);
  }
  return name;
}

function parseSubscriptionFlag(value: unknown, field: string, name: string): boolean {
  if (typeof value !== 'boolean') {
    throw new InvalidSettingsError(`Invalid ${field} for "${name}"`);
  }
  return value;
}

function parseConfigDir(value: unknown, backend: Backend, name: string): string | null {
  if (value === null) {
    return null;
  }
  if (backend !== 'deepseek') {
    throw new InvalidSettingsError(`Only DeepSeek subscriptions can set a config folder ("${name}")`);
  }
  if (
    typeof value !== 'string' ||
    !(value.startsWith('~/') || value.startsWith('/')) ||
    value.includes('\0') ||
    LINE_BREAK_PATTERN.test(value) ||
    value.length > SUBSCRIPTION_LIMITS.configDir
  ) {
    throw new InvalidSettingsError(`Config folder must start with ~/ or / ("${name}")`);
  }
  return value;
}

function parseKeychainService(value: unknown, backend: Backend, name: string): string | null {
  if (value === null) return null;
  if (backend !== 'deepseek') {
    throw new InvalidSettingsError(`Only DeepSeek subscriptions can set a Keychain service ("${name}")`);
  }
  if (typeof value !== 'string' || !value.trim() || value.length > SUBSCRIPTION_LIMITS.keychainService
    || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new InvalidSettingsError(`Invalid Keychain service ("${name}")`);
  }
  return value;
}

function parsePreLaunchCommand(value: unknown, name: string): string | null {
  if (value === null) {
    return null;
  }
  const command = typeof value === 'string' ? value.trim() : '';
  if (!command || LINE_BREAK_PATTERN.test(command) || command.length > SUBSCRIPTION_LIMITS.preLaunchCommand) {
    throw new InvalidSettingsError(
      `Pre-launch command must be one line of 1-${SUBSCRIPTION_LIMITS.preLaunchCommand} characters ("${name}")`,
    );
  }
  return command;
}

function parseEnvEntry(key: string, value: unknown, name: string): string {
  if (!ENV_KEY_PATTERN.test(key)) {
    throw new InvalidSettingsError(`Invalid env key "${key}" ("${name}")`);
  }
  if (isReservedEnvKey(key)) {
    throw new InvalidSettingsError(`Env key "${key}" is reserved ("${name}")`);
  }
  if (typeof value !== 'string' || value.includes('\0') || value.length > SUBSCRIPTION_LIMITS.envValue) {
    throw new InvalidSettingsError(`Invalid value for env key "${key}" ("${name}")`);
  }
  return value;
}

function parseSubscriptionEnv(value: unknown, name: string): Record<string, string> {
  if (!isRecord(value)) {
    throw new InvalidSettingsError(`Invalid env ("${name}")`);
  }
  const entries = Object.entries(value);
  if (entries.length > SUBSCRIPTION_LIMITS.envKeys) {
    throw new InvalidSettingsError(`At most ${SUBSCRIPTION_LIMITS.envKeys} env keys ("${name}")`);
  }
  return Object.fromEntries(entries.map(([key, entry]) => [key, parseEnvEntry(key, entry, name)]));
}

function parseModels(value: unknown, name: string): string[] | null {
  if (value === null) {
    return null;
  }
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((m) => typeof m === 'string' && m.length > 0) ||
    new Set(value).size !== value.length
  ) {
    throw new InvalidSettingsError(`Models must be null or a list of unique names ("${name}")`);
  }
  return [...(value as string[])];
}

function parseSubscription(value: unknown): Subscription {
  if (!isRecord(value)) {
    throw new InvalidSettingsError('Invalid subscription entry');
  }
  const id = parseSubscriptionId(value.id);
  const name = parseSubscriptionName(value.name);
  if (!isActiveBackend(value.backend)) {
    throw new InvalidSettingsError(`Invalid backend for "${name}"`);
  }
  const backend = value.backend;
  return {
    id,
    name,
    backend,
    enabled: parseSubscriptionFlag(value.enabled, 'enabled', name),
    isDefault: parseSubscriptionFlag(value.isDefault, 'isDefault', name),
    configDir: parseConfigDir(value.configDir, backend, name),
    preLaunchCommand: parsePreLaunchCommand(value.preLaunchCommand, name),
    ...(value.keychainService === undefined ? {} : { keychainService: parseKeychainService(value.keychainService, backend, name) }),
    env: parseSubscriptionEnv(value.env, name),
    models: parseModels(value.models, name),
    showQuota: parseSubscriptionFlag(value.showQuota, 'showQuota', name),
  };
}

function checkUnique(subscription: Subscription, accepted: Subscription[]): void {
  if (accepted.some((s) => s.id === subscription.id)) {
    throw new InvalidSettingsError(`Duplicate subscription id "${subscription.id}"`);
  }
  const lowerName = subscription.name.toLowerCase();
  if (accepted.some((s) => s.name.toLowerCase() === lowerName)) {
    throw new InvalidSettingsError(`Duplicate subscription name "${subscription.name}"`);
  }
}

function keepOneDefaultPerBackend(subscriptions: Subscription[], lenient: boolean): Subscription[] {
  const backendsWithDefault = new Set<Backend>();
  return subscriptions.map((s) => {
    if (!s.isDefault) {
      return s;
    }
    if (!backendsWithDefault.has(s.backend)) {
      backendsWithDefault.add(s.backend);
      return s;
    }
    if (!lenient) {
      throw new InvalidSettingsError(`Only one default subscription per backend (${s.backend})`);
    }
    return { ...s, isDefault: false };
  });
}

function clearDisabledDefaults(subscriptions: Subscription[]): Subscription[] {
  return subscriptions.map((s) => (s.isDefault && !s.enabled ? { ...s, isDefault: false } : s));
}

function promoteMissingDefaults(subscriptions: Subscription[]): Subscription[] {
  const backendsWithDefault = new Set(subscriptions.filter((s) => s.isDefault).map((s) => s.backend));
  return subscriptions.map((s) => {
    if (!s.enabled || backendsWithDefault.has(s.backend)) {
      return s;
    }
    backendsWithDefault.add(s.backend);
    return { ...s, isDefault: true };
  });
}

function parseSubscriptions(value: unknown, mode: ParseMode): Subscription[] {
  if (!Array.isArray(value)) {
    if (mode.lenient) {
      mode.onDrop?.({ subscriptions: value });
      return [];
    }
    throw new InvalidSettingsError('Invalid subscriptions');
  }
  const accepted: Subscription[] = [];
  for (const item of value) {
    if (mode.lenient && isRecord(item) && item.backend === 'claude') {
      mode.onDrop?.({ subscriptions: item });
      continue;
    }
    const subscription = parseLeniently(
      () => {
        const parsed = parseSubscription(item);
        checkUnique(parsed, accepted);
        return parsed;
      },
      mode,
      { subscriptions: item },
    );
    if (subscription) {
      accepted.push(subscription);
    }
  }
  return promoteMissingDefaults(keepOneDefaultPerBackend(clearDisabledDefaults(accepted), mode.lenient));
}

function parsePermissionRules(value: unknown): PermissionRule[] {
  if (!Array.isArray(value)) {
    throw new InvalidSettingsError('Invalid permissionRules');
  }
  const rules: PermissionRule[] = [];
  for (const item of value) {
    if (!isRecord(item)) {
      throw new InvalidSettingsError('Invalid permission rule entry');
    }
    if (
      typeof item.id !== 'string' ||
      !item.id ||
      typeof item.repo !== 'string' ||
      !item.repo ||
      typeof item.kind !== 'string' ||
      !VALID_RULE_KINDS.has(item.kind as PermissionRuleKind) ||
      typeof item.pattern !== 'string' ||
      !item.pattern ||
      typeof item.createdAt !== 'string' ||
      !item.createdAt
    ) {
      throw new InvalidSettingsError('Invalid permission rule entry');
    }
    rules.push({
      id: item.id,
      repo: item.repo,
      kind: item.kind as PermissionRuleKind,
      pattern: item.pattern,
      createdAt: item.createdAt,
    });
  }
  return rules;
}

function parsePanelWidth(
  raw: Record<string, unknown>,
  side: PanelSide,
  fallback: number,
  lenient: boolean,
): number {
  const key = side === 'left' ? 'leftPanelWidth' : 'rightPanelWidth';
  if (!Object.hasOwn(raw, key)) {
    return fallback;
  }
  const value = raw[key];
  if (isValidPanelWidth(side, value)) {
    return value;
  }
  if (lenient) {
    return fallback;
  }
  throw new InvalidSettingsError(`Invalid ${key}`);
}

function parseSessionActionPrefs(value: unknown): SessionActionPrefs {
  if (!isRecord(value)) {
    throw new InvalidSettingsError('Invalid sessionActionPrefs');
  }
  const result: SessionActionPrefs = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key !== 'markDone' && key !== 'delete') {
      throw new InvalidSettingsError(`Invalid sessionActionPrefs key: ${key}`);
    }
    if (entry === undefined) {
      continue;
    }
    if (!isRecord(entry) || typeof entry.removeWorktree !== 'boolean') {
      throw new InvalidSettingsError(`Invalid sessionActionPrefs.${key}`);
    }
    result[key] = { removeWorktree: entry.removeWorktree };
  }
  return result;
}

function parseDoneGroupFolded(value: unknown): Record<string, boolean> {
  if (!isRecord(value)) {
    throw new InvalidSettingsError('Invalid doneGroupFolded');
  }
  const result: Record<string, boolean> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!key || typeof entry !== 'boolean') {
      throw new InvalidSettingsError('Invalid doneGroupFolded');
    }
    result[key] = entry;
  }
  return result;
}

function parseNotificationSettings(value: unknown, base: NotificationSettings): NotificationSettings {
  if (!isRecord(value)) {
    throw new InvalidSettingsError('Invalid notifications');
  }
  for (const key of Object.keys(value)) {
    if (!VALID_NOTIFICATION_KEYS.has(key)) {
      throw new InvalidSettingsError(`Invalid notifications key: ${key}`);
    }
  }

  let enabled = base.enabled;
  if (Object.hasOwn(value, 'enabled')) {
    if (typeof value.enabled !== 'boolean') {
      throw new InvalidSettingsError('Invalid notifications.enabled');
    }
    enabled = value.enabled;
  }

  let when = base.when;
  if (Object.hasOwn(value, 'when')) {
    if (typeof value.when !== 'string' || !VALID_NOTIFICATION_WHEN.has(value.when as NotificationWhen)) {
      throw new InvalidSettingsError('Invalid notifications.when');
    }
    when = value.when as NotificationWhen;
  }

  let sound = base.sound;
  if (Object.hasOwn(value, 'sound')) {
    if (typeof value.sound !== 'boolean') {
      throw new InvalidSettingsError('Invalid notifications.sound');
    }
    sound = value.sound;
  }

  const events: NotificationEvents = { ...base.events };
  if (Object.hasOwn(value, 'events')) {
    if (!isRecord(value.events)) {
      throw new InvalidSettingsError('Invalid notifications.events');
    }
    for (const [key, entry] of Object.entries(value.events)) {
      if (!VALID_NOTIFICATION_EVENT_KEYS.has(key as keyof NotificationEvents)) {
        throw new InvalidSettingsError(`Invalid notifications.events key: ${key}`);
      }
      if (typeof entry !== 'boolean') {
        throw new InvalidSettingsError(`Invalid notifications.events.${key}`);
      }
      events[key as keyof NotificationEvents] = entry;
    }
  }

  return {
    enabled,
    when,
    sound,
    events,
  };
}

export function defaultSettings(): Settings {
  return {
    lastTeam: null,
    lastRepo: null,
    teamPickerFolded: false,
    theme: 'dark',
    permissionRules: [],
    leftPanelWidth: PANEL_LIMITS.left.defaultWidth,
    rightPanelWidth: PANEL_LIMITS.right.defaultWidth,
    sessionActionPrefs: {},
    doneGroupFolded: {},
    notifications: defaultNotificationSettings(),
    subscriptions: [],
    lastTeamByRepo: {},
    sessionProfiles: {},
  };
}

function parseSettingsObject(raw: unknown, base: Settings, options: ParseMode): Settings {
  if (!isRecord(raw)) {
    throw new InvalidSettingsError('Settings must be a JSON object');
  }

  let lastTeam = base.lastTeam;
  if (Object.hasOwn(raw, 'lastTeam')) {
    try {
      lastTeam = raw.lastTeam === null ? null : parseTeam(raw.lastTeam);
    } catch (err) {
      // Older lastTeam records could contain ambiguous implementer identities.
      if (!options.lenient || !(err instanceof InvalidImplementerIdentityError)) throw err;
      options.onDrop?.({ lastTeam: raw.lastTeam });
    }
  }

  let lastRepo = base.lastRepo;
  if (Object.hasOwn(raw, 'lastRepo')) {
    if (raw.lastRepo !== null && typeof raw.lastRepo !== 'string') {
      throw new InvalidSettingsError('Invalid lastRepo');
    }
    lastRepo = raw.lastRepo;
  }

  let teamPickerFolded = base.teamPickerFolded;
  if (Object.hasOwn(raw, 'teamPickerFolded')) {
    if (typeof raw.teamPickerFolded !== 'boolean') {
      throw new InvalidSettingsError('Invalid teamPickerFolded');
    }
    teamPickerFolded = raw.teamPickerFolded;
  }

  let theme = base.theme;
  if (Object.hasOwn(raw, 'theme')) {
    if (raw.theme !== 'dark' && raw.theme !== 'light') {
      throw new InvalidSettingsError('Invalid theme');
    }
    theme = raw.theme;
  }

  let permissionRules = base.permissionRules;
  if (Object.hasOwn(raw, 'permissionRules')) {
    permissionRules = parsePermissionRules(raw.permissionRules);
  }

  const leftPanelWidth = parsePanelWidth(raw, 'left', base.leftPanelWidth, options.lenient);
  const rightPanelWidth = parsePanelWidth(raw, 'right', base.rightPanelWidth, options.lenient);

  let sessionActionPrefs: SessionActionPrefs = {
    ...(base.sessionActionPrefs.markDone ? { markDone: { ...base.sessionActionPrefs.markDone } } : {}),
    ...(base.sessionActionPrefs.delete ? { delete: { ...base.sessionActionPrefs.delete } } : {}),
  };
  if (Object.hasOwn(raw, 'sessionActionPrefs')) {
    sessionActionPrefs = parseSessionActionPrefs(raw.sessionActionPrefs);
  }

  let doneGroupFolded: Record<string, boolean> = { ...base.doneGroupFolded };
  if (Object.hasOwn(raw, 'doneGroupFolded')) {
    doneGroupFolded = parseDoneGroupFolded(raw.doneGroupFolded);
  }

  let notifications: NotificationSettings = {
    ...base.notifications,
    events: { ...base.notifications.events },
  };
  if (Object.hasOwn(raw, 'notifications')) {
    notifications = parseNotificationSettings(raw.notifications, notifications);
  }

  let subscriptions = base.subscriptions;
  if (Object.hasOwn(raw, 'subscriptions')) {
    subscriptions = parseSubscriptions(raw.subscriptions, options);
  }

  let lastTeamByRepo = base.lastTeamByRepo;
  if (Object.hasOwn(raw, 'lastTeamByRepo')) {
    lastTeamByRepo = parseLastTeamByRepo(raw.lastTeamByRepo, base.lastTeamByRepo, options);
  }

  const sessionProfiles = Object.hasOwn(raw, 'sessionProfiles')
    ? parseSessionProfiles(raw.sessionProfiles, base.sessionProfiles, options)
    : base.sessionProfiles;

  const setupCheckAcknowledged = Object.hasOwn(raw, 'setupCheckAcknowledged')
    ? raw.setupCheckAcknowledged
    : base.setupCheckAcknowledged;
  if (setupCheckAcknowledged !== undefined && typeof setupCheckAcknowledged !== 'boolean') {
    throw new InvalidSettingsError('Invalid setupCheckAcknowledged');
  }

  return {
    lastTeam,
    lastRepo,
    teamPickerFolded,
    theme,
    permissionRules,
    leftPanelWidth,
    rightPanelWidth,
    sessionActionPrefs,
    doneGroupFolded,
    notifications,
    subscriptions,
    lastTeamByRepo,
    sessionProfiles,
    ...(setupCheckAcknowledged === undefined ? {} : { setupCheckAcknowledged }),
  };
}

async function placeBadFile(filePath: string, place: (target: string) => Promise<void>): Promise<string> {
  const stamp = Date.now();
  const target = `${filePath}.bad-${stamp}`;
  try {
    await place(target);
    return target;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      const fallback = `${filePath}.bad-${stamp}-${crypto.randomBytes(3).toString('hex')}`;
      await place(fallback);
      return fallback;
    }
    throw err;
  }
}

function moveCorruptFile(filePath: string): Promise<string> {
  return placeBadFile(filePath, (target) => fs.rename(filePath, target));
}

function copyBadFile(filePath: string, content: string): Promise<string> {
  return placeBadFile(filePath, async (target) => {
    await fs.writeFile(target, content, { encoding: 'utf8', mode: SETTINGS_FILE_MODE, flag: 'wx', flush: true });
    await fs.chmod(target, SETTINGS_FILE_MODE);
  });
}

async function writeAtomicJson(filePath: string, data: Settings): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `.settings.json.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  try {
    const persisted = { ...data, _subscriptionSeedVersion: SUBSCRIPTION_SEED_VERSION };
    await writeFileDurably(tmpPath, `${JSON.stringify(persisted, null, 2)}\n`, SETTINGS_FILE_MODE);
    await fs.chmod(tmpPath, SETTINGS_FILE_MODE);
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

type StoredSettings =
  | { kind: 'seeded'; settings: Settings; needsProviderMigration: boolean; needsReleaseMigration: boolean; needsNotificationMigration: boolean }
  | { kind: 'unseeded'; settings: Settings }
  | { kind: 'corrupt' };

type DropHandler = (rawText: string, dropped: unknown[]) => Promise<void>;

async function readStoredSettings(filePath: string, onDrops: DropHandler): Promise<StoredSettings> {
  let rawText: string;
  try {
    rawText = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'unseeded', settings: defaultSettings() };
    }
    throw err;
  }

  let parsed: unknown;
  let settings: Settings;
  const dropped: unknown[] = [];
  try {
    parsed = JSON.parse(rawText);
    settings = parseSettingsObject(parsed, defaultSettings(), {
      lenient: true,
      onDrop: (entry) => dropped.push(entry),
    });
  } catch {
    return { kind: 'corrupt' };
  }
  if (dropped.length > 0) {
    await onDrops(rawText, dropped);
  }
  if (hasSubscriptionList(parsed)) {
    const notifications = isRecord(parsed.notifications) ? parsed.notifications : null;
    const events = isRecord(notifications?.events) ? notifications.events : {};
    return {
      kind: 'seeded',
      settings,
      needsProviderMigration: typeof parsed._subscriptionSeedVersion !== 'number' || parsed._subscriptionSeedVersion < 1,
      needsReleaseMigration: typeof parsed._subscriptionSeedVersion !== 'number' || parsed._subscriptionSeedVersion < SUBSCRIPTION_SEED_VERSION,
      needsNotificationMigration: dropped.length === 0 && !Object.hasOwn(events, 'stageNeedsYou'),
    };
  }
  return { kind: 'unseeded', settings };
}

function hasSubscriptionList(parsed: unknown): parsed is Record<string, unknown> {
  return isRecord(parsed) && Array.isArray(parsed.subscriptions);
}

export function createSettingsStore(dataDir: string): SettingsStore {
  const filePath = path.join(dataDir, 'settings.json');
  let writeQueue: Promise<unknown> = Promise.resolve();
  let pendingSeed: Promise<Settings> | null = null;
  let corruptBackup: string | null = null;
  const dropBackups = new Map<string, Promise<string>>();

  const copyOncePerDrop: DropHandler = async (rawText, dropped) => {
    const key = JSON.stringify(dropped);
    let backup = dropBackups.get(key);
    if (!backup) {
      backup = copyBadFile(filePath, rawText).catch((err) => {
        dropBackups.delete(key);
        throw err;
      });
      dropBackups.set(key, backup);
    }
    await backup;
  };

  const enqueue = <T>(op: () => Promise<T>): Promise<T> => {
    const next = writeQueue.then(op, op);
    writeQueue = next.catch(() => {});
    return next;
  };

  const loadOrSeedInQueue = async (): Promise<Settings> => {
    const stored = await readStoredSettings(filePath, copyOncePerDrop);
    if (stored.kind === 'seeded') {
      if (!stored.needsReleaseMigration && !stored.needsNotificationMigration) {
        return stored.settings;
      }
      const migrated = stored.needsProviderMigration
        ? { ...stored.settings, subscriptions: addCodexSubscription(stored.settings.subscriptions) }
        : stored.settings;
      await writeAtomicJson(filePath, migrated);
      return migrated;
    }
    if (stored.kind === 'corrupt') {
      corruptBackup = await moveCorruptFile(filePath);
    }
    const base = stored.kind === 'unseeded' ? stored.settings : defaultSettings();
    const seeded: Settings = { ...base, subscriptions: seedSubscriptions() };
    await writeAtomicJson(filePath, seeded);
    return seeded;
  };

  const seedOnce = (): Promise<Settings> => {
    if (!pendingSeed) {
      pendingSeed = enqueue(loadOrSeedInQueue).finally(() => {
        pendingSeed = null;
      });
    }
    return pendingSeed;
  };

  const read = async (): Promise<Settings> => {
    const stored = await readStoredSettings(filePath, copyOncePerDrop);
    if (stored.kind === 'seeded' && !stored.needsReleaseMigration && !stored.needsNotificationMigration) {
      return stored.settings;
    }
    return structuredClone(await seedOnce());
  };

  const write = (settings: Settings): Promise<Settings> =>
    enqueue(async () => {
      const validated = parseSettingsObject(settings, defaultSettings(), { lenient: false });
      await writeAtomicJson(filePath, validated);
      return validated;
    });

  const update = (patch: unknown): Promise<Settings> =>
    enqueue(async () => {
      const current = await loadOrSeedInQueue();
      const merged = parseSettingsObject(patch, current, { lenient: false });
      await writeAtomicJson(filePath, merged);
      return merged;
    });

  return {
    read,
    write,
    update,
    corruptBackupPath: () => corruptBackup,
  };
}
