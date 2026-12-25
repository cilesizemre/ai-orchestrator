import crypto from 'node:crypto';
import type { PermissionOptionView, PermissionRulePreview, ServerEvent } from '../../shared/protocol.js';
import type { PermissionAnswer } from '../acp/acpClient.js';
import type { SettingsStore } from '../settings/settingsStore.js';
import {
  matches,
  normalizeRealPath,
  requiresExactCommandRule,
  savableRuleFor,
  type PermissionRule,
  type RuleOptions,
} from './rules.js';

export interface SessionContext {
  repo: string;
  checkoutPath: string;
}

export interface PermissionBrokerOptions {
  settingsStore: SettingsStore;
  getSessionContext: (sessionId: string) => SessionContext | null;
  logAppEvent?: (sessionId: string, kind: string, payload: Record<string, unknown>) => void;
  onStatusChange?: (sessionId: string, status: 'waiting' | 'running') => Promise<void> | void;
  onEvent?: (event: ServerEvent) => void;
  protectedNames?: readonly string[];
}

interface PendingEntry {
  permissionId: string;
  sessionId: string;
  repo: string;
  checkoutPath: string;
  toolCall: unknown;
  options: PermissionOptionView[];
  rule: DerivedRule | null;
  resolve: (answer: PermissionAnswer) => void;
}

type DerivedRule = Omit<PermissionRule, 'id' | 'createdAt'>;

function previewRule(rule: DerivedRule): PermissionRulePreview {
  return {
    kind: rule.kind,
    pattern: rule.pattern,
    exact: rule.kind === 'execute' && requiresExactCommandRule(rule.pattern),
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePermissionOptions(req: unknown): PermissionOptionView[] {
  if (!isRecord(req) || !Array.isArray(req.options)) {
    return [];
  }
  const result: PermissionOptionView[] = [];
  for (const item of req.options) {
    if (
      isRecord(item) &&
      typeof item.optionId === 'string' &&
      typeof item.name === 'string' &&
      typeof item.kind === 'string'
    ) {
      result.push({ optionId: item.optionId, name: item.name, kind: item.kind });
    }
  }
  return result;
}

function isAllowOptionKind(kind: string): boolean {
  return kind === 'allow_once' || kind === 'allow_always';
}

export class PermissionBroker {
  private readonly settingsStore: SettingsStore;
  private readonly getSessionContext: (sessionId: string) => SessionContext | null;
  private readonly logAppEvent:
    | ((sessionId: string, kind: string, payload: Record<string, unknown>) => void)
    | undefined;
  private readonly onStatusChange:
    | ((sessionId: string, status: 'waiting' | 'running') => Promise<void> | void)
    | undefined;
  private readonly onEvent: ((event: ServerEvent) => void) | undefined;
  private readonly ruleOptions: RuleOptions;
  private readonly pending = new Map<string, PendingEntry>();
  private ruleWriteQueue: Promise<void> = Promise.resolve();

  constructor(opts: PermissionBrokerOptions) {
    this.settingsStore = opts.settingsStore;
    this.getSessionContext = opts.getSessionContext;
    this.logAppEvent = opts.logAppEvent;
    this.onStatusChange = opts.onStatusChange;
    this.onEvent = opts.onEvent;
    this.ruleOptions = opts.protectedNames ? { protectedNames: opts.protectedNames } : {};
  }

  hasPending(sessionId: string): boolean {
    for (const entry of this.pending.values()) {
      if (entry.sessionId === sessionId) {
        return true;
      }
    }
    return false;
  }

  pendingCount(sessionId: string): number {
    let count = 0;
    for (const entry of this.pending.values()) {
      if (entry.sessionId === sessionId) {
        count += 1;
      }
    }
    return count;
  }

  async request(sessionId: string, req: unknown): Promise<PermissionAnswer> {
    const toolCall = isRecord(req) ? req.toolCall : null;
    const options = parsePermissionOptions(req);
    const context = this.getSessionContext(sessionId);
    const repo = context?.repo ?? '';
    const checkoutPath = context?.checkoutPath ?? repo;

    const settings = await this.settingsStore.read();
    const matchedRule = repo
      ? settings.permissionRules.find((rule) => matches(rule, { repo, checkoutPath, toolCall }, this.ruleOptions))
      : undefined;
    const allowOnceOption = options.find((opt) => opt.kind === 'allow_once');

    if (matchedRule && allowOnceOption) {
      const permissionId = crypto.randomUUID();
      this.logAppEvent?.(sessionId, 'permission.auto', {
        permissionId,
        ruleId: matchedRule.id,
        optionId: allowOnceOption.optionId,
        toolCall,
        options,
      });
      this.onEvent?.({
        type: 'permission.resolved',
        sessionId,
        permissionId,
        outcome: 'selected',
        optionId: allowOnceOption.optionId,
        autoAllowed: true,
      });
      return { optionId: allowOnceOption.optionId };
    }

    const permissionId = crypto.randomUUID();
    const rule = savableRuleFor({ repo, checkoutPath, toolCall }, this.ruleOptions);
    const preview = rule ? { rule: previewRule(rule) } : {};
    let resolveAnswer!: (answer: PermissionAnswer) => void;
    const answerPromise = new Promise<PermissionAnswer>((resolve) => {
      resolveAnswer = resolve;
    });

    this.pending.set(permissionId, {
      permissionId,
      sessionId,
      repo,
      checkoutPath,
      toolCall,
      options,
      rule,
      resolve: resolveAnswer,
    });

    this.logAppEvent?.(sessionId, 'permission.request', {
      permissionId,
      toolCall,
      options,
      ...preview,
    });

    await this.onStatusChange?.(sessionId, 'waiting');

    if (this.pending.has(permissionId)) {
      this.onEvent?.({
        type: 'permission.request',
        sessionId,
        permissionId,
        toolCall,
        options,
        ...preview,
      });
    }

    return answerPromise;
  }

  async answer(
    sessionId: string,
    requestId: string,
    optionId: string | null,
    remember = false,
  ): Promise<void> {
    const entry = this.pending.get(requestId);
    if (!entry || entry.sessionId !== sessionId) {
      throw new Error(`Permission request not found: ${requestId}`);
    }
    const selectedOption = optionId === null ? null : entry.options.find((opt) => opt.optionId === optionId);
    if (selectedOption === undefined) {
      throw new Error(`Unknown permission option: ${optionId}`);
    }

    this.pending.delete(requestId);

    const answer: PermissionAnswer = optionId === null ? { cancelled: true } : { optionId };
    const outcome = optionId === null ? 'cancelled' : 'selected';
    entry.resolve(answer);

    const ruleToSave = remember && selectedOption && isAllowOptionKind(selectedOption.kind) ? entry.rule : null;
    const ruleResult = ruleToSave ? await this.saveRule(ruleToSave) : {};

    this.logAppEvent?.(sessionId, 'permission.answered', {
      permissionId: requestId,
      outcome,
      ...(optionId !== null ? { optionId } : {}),
      ...ruleResult,
    });

    this.onEvent?.({
      type: 'permission.resolved',
      sessionId,
      permissionId: requestId,
      outcome,
      ...(optionId !== null ? { optionId } : {}),
    });

    if (!this.hasPending(sessionId)) {
      await this.onStatusChange?.(sessionId, 'running');
    }
  }

  private async saveRule(rule: DerivedRule): Promise<{ ruleId: string; rulePattern: string } | { ruleError: string }> {
    try {
      return { ruleId: await this.persistRule(rule), rulePattern: rule.pattern };
    } catch (err) {
      return { ruleError: errorMessage(err) };
    }
  }

  cancelSession(sessionId: string, outcome: 'expired' | 'cancelled' = 'expired'): void {
    const matching: PendingEntry[] = [];
    for (const [id, entry] of this.pending) {
      if (entry.sessionId === sessionId) {
        this.pending.delete(id);
        matching.push(entry);
      }
    }

    for (const entry of matching) {
      const eventKind = outcome === 'expired' ? 'permission.expired' : 'permission.answered';
      this.logAppEvent?.(sessionId, eventKind, {
        permissionId: entry.permissionId,
        outcome,
      });
      this.onEvent?.({
        type: 'permission.resolved',
        sessionId,
        permissionId: entry.permissionId,
        outcome,
      });
      entry.resolve({ cancelled: true });
    }
  }

  expireAll(): void {
    const sessionIds = new Set<string>();
    for (const entry of this.pending.values()) {
      sessionIds.add(entry.sessionId);
    }
    for (const sessionId of sessionIds) {
      this.cancelSession(sessionId, 'expired');
    }
  }

  private persistRule(derived: DerivedRule): Promise<string> {
    const run = async (): Promise<string> => {
      const current = await this.settingsStore.read();
      const targetRepo = normalizeRealPath(derived.repo);
      const existing = current.permissionRules.find(
        (rule) =>
          rule.kind === derived.kind &&
          rule.pattern === derived.pattern &&
          normalizeRealPath(rule.repo) === targetRepo,
      );
      if (existing) {
        return existing.id;
      }
      const nextRule: PermissionRule = {
        id: crypto.randomUUID(),
        repo: derived.repo,
        kind: derived.kind,
        pattern: derived.pattern,
        createdAt: new Date().toISOString(),
      };
      await this.settingsStore.update({
        permissionRules: [...current.permissionRules, nextRule],
      });
      return nextRule.id;
    };

    const resultPromise = this.ruleWriteQueue.catch(() => {}).then(run);
    this.ruleWriteQueue = resultPromise.then(
      () => {},
      () => {},
    );
    return resultPromise;
  }
}
