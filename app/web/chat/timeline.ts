import {
  extractCommandString,
  extractStageIdsFromOutput,
  extractUpdateOutputText,
  StageTerminalOutputs,
  stageCommands,
  stageLinkFromPayload,
  type StageLink,
} from '../../server/impl/stageCommands.js';
import type { ModeOption } from '../../shared/catalog.js';
import type { PermissionOptionView, PermissionRulePreview } from '../../shared/protocol.js';
import { isCoordinatorMode, type AttachmentRef, type LoggedEvent } from '../../shared/types.js';

export interface ToolCallView {
  id: string;
  title: string;
  kind: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'stopped';
  input: unknown;
  output: string;
  startedAt: string;
  endedAt: string | null;
}

export type PermissionItemState = 'pending' | 'selected' | 'cancelled' | 'expired' | 'auto';

export function isAllowOptionKind(kind: string): boolean {
  return kind === 'allow_once' || kind === 'allow_always';
}

export function selectedPermissionOption(
  item: Pick<PermissionItem, 'options' | 'selectedOptionId'>,
): PermissionOptionView | undefined {
  return item.selectedOptionId === null
    ? undefined
    : item.options.find((option) => option.optionId === item.selectedOptionId);
}

export interface PermissionItem {
  kind: 'permission';
  requestId: string;
  title: string;
  toolKind: string;
  detail: string | null;
  options: PermissionOptionView[];
  state: PermissionItemState;
  selectedOptionId: string | null;
  ruleId: string | null;
  rule: PermissionRulePreview | null;
  savedRulePattern: string | null;
}

interface UserPromptItem {
  kind: 'user';
  text: string;
  at: string;
  attachments?: AttachmentRef[];
  failure?: string;
}

export type ChatItem =
  | UserPromptItem
  | { kind: 'assistant'; text: string; at: string }
  | { kind: 'thought'; text: string }
  | { kind: 'tool'; call: ToolCallView }
  | { kind: 'toolGroup'; calls: ToolCallView[]; label: string }
  | {
      kind: 'subagent';
      id: string;
      title: string;
      model: string | null;
      effort: string | null;
      stopped?: true;
      items: ChatItem[];
    }
  | PermissionItem
  | { kind: 'stage'; stageId: string | null; toolCallId: string; callMeta: StageCallMeta }
  | { kind: 'stopped' }
  | { kind: 'notice'; text: string; tone: 'info' | 'warn' | 'error' };

export interface AvailableCommandItem {
  name: string;
  description: string;
  inputHint: string | null;
}

export interface StageCallMeta {
  toolCallId: string;
  command: string | null;
  status: ToolCallView['status'];
  output: string;
  exitCode: number | null;
  fallbacks: string[];
  statusLine: string | null;
  promptHeading?: string | null;
  startedAt: string;
  endedAt: string | null;
}

export function resolveStageId(stageId: string | null, linkedStageId?: string | null): string | null {
  return stageId === 'none' ? null : (stageId ?? linkedStageId ?? null);
}

export function latestStageCalls(
  items: ChatItem[],
  stageIdByToolCall: Record<string, string> = {},
): Map<string, StageCallMeta> {
  const calls = new Map<string, StageCallMeta>();
  for (const item of items) {
    if (item.kind !== 'stage') continue;
    const id = resolveStageId(item.stageId, stageIdByToolCall[item.toolCallId]);
    if (id) calls.set(id, item.callMeta);
  }
  return calls;
}

// Match status lines in impl command output.
const STAGE_STATUS_LINE_RE = /^status:[ \t]*(.+)$/m;

// Match fallback lines in impl command output.
const STAGE_FALLBACK_LINE_RE = /^fallback:[ \t]*(.+)$/gm;
const MAX_TERMINAL_STAGE_SUMMARY = 16_384;

// Match non-zero exit code markers in shell tool output.
const EXIT_CODE_TEXT_RE = /(?:exit[_\s]+code|exited with code)[:\s]+(\d+)/i;

const GROUPABLE_KINDS = new Set(['read', 'search', 'fetch']);
const VALID_TOOL_STATUSES = new Set<ToolCallView['status']>([
  'pending',
  'in_progress',
  'completed',
  'failed',
]);

type ToolLifecycle = Pick<ToolCallView, 'status' | 'endedAt'>;

interface PromptTurn {
  calls: Set<ToolLifecycle>;
  heading: string | null;
  prompt: UserPromptItem | null;
  stopped: boolean;
}

type RawEntry =
  | { kind: 'item'; item: ChatItem; messageId?: string | null }
  | {
      kind: 'toolEntry';
      toolCallId: string;
      call: ToolCallView;
      stage: boolean;
      stageId: string | null;
      stageOutput: string;
      exitCode: number | null;
      promptHeading: string | null;
    }
  | { kind: 'subagentEntry'; state: SubagentState }
  | { kind: 'turnEnd'; turn: PromptTurn };

interface SubagentState {
  id: string;
  title: string;
  hasExplicitTitle: boolean;
  model: string | null;
  effort: null;
  timeline: TimelineCollector;
  replyEntryIndex: number | null;
  hasToolResponseReply: boolean;
  tool: ToolLifecycle;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractTextFromBlock(block: unknown): string {
  if (!isRecord(block)) {
    return '';
  }
  if (block.type === 'text' && typeof block.text === 'string') {
    return block.text;
  }
  if (block.type === 'content' && isRecord(block.content)) {
    return extractTextFromBlock(block.content);
  }
  return '';
}

function extractTextFromBlocks(blocks: unknown): string {
  if (!Array.isArray(blocks)) {
    return '';
  }
  const parts: string[] = [];
  for (const block of blocks) {
    const text = extractTextFromBlock(block);
    if (text) {
      parts.push(text);
    }
  }
  return parts.join('\n');
}

function extractToolContentText(content: unknown): string {
  if (!Array.isArray(content)) {
    return '';
  }
  const parts: string[] = [];
  for (const item of content) {
    if (!isRecord(item)) {
      continue;
    }
    if (item.type === 'content') {
      const text = extractTextFromBlock(item.content);
      if (text) {
        parts.push(text);
      }
    } else if (item.type === 'diff' && typeof item.path === 'string') {
      parts.push(item.path);
    }
  }
  return parts.join('\n');
}

function extractRawOutputText(rawOutput: unknown): string {
  if (typeof rawOutput === 'string') {
    return rawOutput;
  }
  if (Array.isArray(rawOutput)) {
    const joined = extractTextFromBlocks(rawOutput);
    if (joined) {
      return joined;
    }
  }
  if (isRecord(rawOutput)) {
    if (typeof rawOutput.output === 'string') {
      return rawOutput.output;
    }
    if (typeof rawOutput.stdout === 'string' || typeof rawOutput.stderr === 'string') {
      const outParts: string[] = [];
      if (typeof rawOutput.stdout === 'string' && rawOutput.stdout) {
        outParts.push(rawOutput.stdout);
      }
      if (typeof rawOutput.stderr === 'string' && rawOutput.stderr) {
        outParts.push(rawOutput.stderr);
      }
      return outParts.join('\n');
    }
  }
  if (rawOutput === null || rawOutput === undefined) {
    return '';
  }
  try {
    return JSON.stringify(rawOutput, null, 2);
  } catch {
    return String(rawOutput);
  }
}

function extractPermissionDetail(toolCall: unknown): string | null {
  if (!isRecord(toolCall)) {
    return null;
  }
  for (const source of [toolCall.rawInput, toolCall.args]) {
    if (!isRecord(source)) {
      continue;
    }
    const cmd = extractCommandString(source);
    if (cmd && cmd.trim()) {
      return cmd.trim();
    }
    for (const key of ['file_path', 'path', 'TargetFile', 'AbsolutePath', 'filePath']) {
      const value = source[key];
      if (typeof value === 'string' && value.trim()) {
        return value.trim();
      }
    }
  }
  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) {
      if (isRecord(loc) && typeof loc.path === 'string' && loc.path.trim()) {
        return loc.path.trim();
      }
    }
  }
  return null;
}

function extractPermissionTitle(toolCall: unknown): string {
  if (!isRecord(toolCall)) {
    return 'Tool action';
  }
  if (typeof toolCall.title === 'string' && toolCall.title.trim()) {
    return toolCall.title.trim();
  }
  if (typeof toolCall.name === 'string' && toolCall.name.trim()) {
    return toolCall.name.trim();
  }
  return 'Tool action';
}

function extractPermissionToolKind(toolCall: unknown): string {
  if (isRecord(toolCall) && typeof toolCall.kind === 'string' && toolCall.kind) {
    return toolCall.kind;
  }
  return 'other';
}

function parsePermissionOptions(raw: unknown): PermissionOptionView[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: PermissionOptionView[] = [];
  for (const item of raw) {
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

const RULE_PREVIEW_KINDS = new Set(['execute', 'edit', 'other']);

function parsePermissionRule(raw: unknown): PermissionRulePreview | null {
  if (
    !isRecord(raw) ||
    typeof raw.kind !== 'string' ||
    !RULE_PREVIEW_KINDS.has(raw.kind) ||
    typeof raw.pattern !== 'string' ||
    !raw.pattern
  ) {
    return null;
  }
  return { kind: raw.kind as PermissionRulePreview['kind'], pattern: raw.pattern, exact: raw.exact === true };
}

function getClaudeCodeMeta(update: Record<string, unknown>): Record<string, unknown> | null {
  if (!isRecord(update._meta)) {
    return null;
  }
  return isRecord(update._meta.claudeCode) ? update._meta.claudeCode : null;
}

function isAgentToolUpdate(update: Record<string, unknown>): boolean {
  const claudeCode = getClaudeCodeMeta(update);
  if (claudeCode?.toolName === 'Agent') {
    return true;
  }
  return update.name === 'Agent';
}

function parseToolStatus(value: unknown): ToolCallView['status'] | null {
  if (typeof value === 'string' && VALID_TOOL_STATUSES.has(value as ToolCallView['status'])) {
    return value as ToolCallView['status'];
  }
  return null;
}

function formatGroupLabel(calls: ToolCallView[]): string {
  let reads = 0;
  let searches = 0;
  let fetches = 0;
  for (const call of calls) {
    if (call.kind === 'read') {
      reads += 1;
    } else if (call.kind === 'search') {
      searches += 1;
    } else if (call.kind === 'fetch') {
      fetches += 1;
    }
  }

  const parts: string[] = [];
  if (reads > 0) {
    parts.push(`Read ${reads} ${reads === 1 ? 'file' : 'files'}`);
  }
  if (searches > 0) {
    parts.push(`${searches} ${searches === 1 ? 'search' : 'searches'}`);
  }
  if (fetches > 0) {
    parts.push(`${fetches} ${fetches === 1 ? 'fetch' : 'fetches'}`);
  }
  return parts.join(' · ');
}

function groupReadOnlyTools(items: ChatItem[]): ChatItem[] {
  const result: ChatItem[] = [];
  let buffer: ToolCallView[] = [];

  const flush = (): void => {
    if (buffer.length === 0) {
      return;
    }
    if (buffer.length === 1) {
      result.push({ kind: 'tool', call: buffer[0]! });
    } else {
      result.push({ kind: 'toolGroup', calls: buffer, label: formatGroupLabel(buffer) });
    }
    buffer = [];
  };

  for (const item of items) {
    if (item.kind === 'tool' && item.call.status === 'completed' && GROUPABLE_KINDS.has(item.call.kind)) {
      buffer.push(item.call);
    } else {
      flush();
      result.push(item);
    }
  }
  flush();
  return result;
}

function extractAttachmentRefs(raw: unknown): AttachmentRef[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const refs: AttachmentRef[] = [];
  for (const item of raw) {
    if (
      !isRecord(item) ||
      typeof item.id !== 'string' ||
      typeof item.name !== 'string' ||
      typeof item.mimeType !== 'string' ||
      typeof item.size !== 'number' ||
      typeof item.storedName !== 'string' ||
      (item.kind !== 'image' && item.kind !== 'text' && item.kind !== 'file')
    ) {
      continue;
    }
    refs.push({
      id: item.id,
      name: item.name,
      mimeType: item.mimeType,
      size: item.size,
      kind: item.kind,
      storedName: item.storedName,
      ...(typeof item.copiedToCheckout === 'string' ? { copiedToCheckout: item.copiedToCheckout } : {}),
    });
  }
  return refs;
}

class TimelineCollector {
  private readonly entries: RawEntry[] = [];
  private readonly toolMap = new Map<string, Extract<RawEntry, { kind: 'toolEntry' }>>();
  private readonly terminalOutputs = new StageTerminalOutputs();
  private readonly subagentMap = new Map<string, SubagentState>();
  private readonly childSessionToSubagent = new Map<string, SubagentState>();
  private readonly permissionsById = new Map<string, PermissionItem>();
  private readonly permissionsByRpcId = new Map<string, PermissionItem>();
  private readonly unmatchedIncomingPermissions: PermissionItem[] = [];
  private readonly promptTexts = new Set<string>();
  private pendingUserChunk: { text: string; at: string; messageId: string | null } | null = null;

  endTurn(turn: PromptTurn): void {
    this.flushUserChunk();
    this.entries.push({ kind: 'turnEnd', turn });
  }

  addOutgoingPrompt(text: string, at: string, attachments: AttachmentRef[]): UserPromptItem {
    this.flushUserChunk();
    if (text) {
      this.promptTexts.add(text);
    }
    const item: UserPromptItem = {
      kind: 'user',
      text,
      at,
      ...(attachments.length > 0 ? { attachments } : {}),
    };
    this.entries.push({ kind: 'item', item });
    return item;
  }

  addIncomingPermission(rpcId: string | null, toolCall: unknown, rawOptions: unknown): void {
    this.flushUserChunk();
    const item: PermissionItem = {
      kind: 'permission',
      requestId: rpcId ?? '',
      title: extractPermissionTitle(toolCall),
      toolKind: extractPermissionToolKind(toolCall),
      detail: extractPermissionDetail(toolCall),
      options: parsePermissionOptions(rawOptions),
      state: 'pending',
      selectedOptionId: null,
      ruleId: null,
      rule: null,
      savedRulePattern: null,
    };
    this.entries.push({ kind: 'item', item });
    if (rpcId) {
      this.permissionsByRpcId.set(rpcId, item);
    }
    this.unmatchedIncomingPermissions.push(item);
  }

  addOrUpdateAppPermissionRequest(permissionId: string, toolCall: unknown, rawOptions: unknown, rawRule: unknown): void {
    this.flushUserChunk();
    const existing = this.permissionsById.get(permissionId) ?? this.unmatchedIncomingPermissions.shift();
    const options = parsePermissionOptions(rawOptions);
    const rule = parsePermissionRule(rawRule);
    if (existing) {
      existing.requestId = permissionId;
      existing.rule = rule;
      if (toolCall !== undefined && toolCall !== null) {
        existing.title = extractPermissionTitle(toolCall);
        existing.toolKind = extractPermissionToolKind(toolCall);
        existing.detail = extractPermissionDetail(toolCall);
      }
      if (options.length > 0) {
        existing.options = options;
      }
      this.permissionsById.set(permissionId, existing);
      return;
    }

    const item: PermissionItem = {
      kind: 'permission',
      requestId: permissionId,
      title: extractPermissionTitle(toolCall),
      toolKind: extractPermissionToolKind(toolCall),
      detail: extractPermissionDetail(toolCall),
      options,
      state: 'pending',
      selectedOptionId: null,
      ruleId: null,
      rule,
      savedRulePattern: null,
    };
    this.permissionsById.set(permissionId, item);
    this.entries.push({ kind: 'item', item });
  }

  addOrUpdateAppPermissionAuto(
    permissionId: string,
    ruleId: string | null,
    optionId: string | null,
    toolCall: unknown,
    rawOptions: unknown,
  ): void {
    this.flushUserChunk();
    const existing = this.permissionsById.get(permissionId) ?? this.unmatchedIncomingPermissions.shift();
    const options = parsePermissionOptions(rawOptions);
    if (existing) {
      existing.requestId = permissionId;
      if (toolCall !== undefined && toolCall !== null) {
        existing.title = extractPermissionTitle(toolCall);
        existing.toolKind = extractPermissionToolKind(toolCall);
        existing.detail = extractPermissionDetail(toolCall);
      }
      if (options.length > 0) {
        existing.options = options;
      }
      existing.state = 'auto';
      existing.selectedOptionId = optionId;
      existing.ruleId = ruleId;
      this.permissionsById.set(permissionId, existing);
      return;
    }

    const item: PermissionItem = {
      kind: 'permission',
      requestId: permissionId,
      title: extractPermissionTitle(toolCall),
      toolKind: extractPermissionToolKind(toolCall),
      detail: extractPermissionDetail(toolCall),
      options,
      state: 'auto',
      selectedOptionId: optionId,
      ruleId,
      rule: null,
      savedRulePattern: null,
    };
    this.permissionsById.set(permissionId, item);
    this.entries.push({ kind: 'item', item });
  }

  resolvePermissionById(
    permissionId: string,
    state: PermissionItemState,
    optionId: string | null,
    savedRulePattern: string | null = null,
  ): void {
    const item = this.permissionsById.get(permissionId);
    if (!item) {
      return;
    }
    item.state = state;
    if (optionId !== null) {
      item.selectedOptionId = optionId;
    }
    if (savedRulePattern !== null) {
      item.savedRulePattern = savedRulePattern;
    }
  }

  resolvePermissionByRpcId(rpcId: string, outcome: unknown): void {
    const item = this.permissionsByRpcId.get(rpcId);
    if (!item || item.state !== 'pending' || !isRecord(outcome)) {
      return;
    }
    if (outcome.outcome === 'selected') {
      item.state = 'selected';
      item.selectedOptionId = typeof outcome.optionId === 'string' ? outcome.optionId : null;
    } else if (outcome.outcome === 'cancelled') {
      item.state = 'cancelled';
    }
  }

  expirePendingPermissions(): void {
    for (const entry of this.entries) {
      if (entry.kind === 'item' && entry.item.kind === 'permission' && entry.item.state === 'pending') {
        entry.item.state = 'expired';
      }
    }
    this.unmatchedIncomingPermissions.length = 0;
  }

  addNotice(text: string, tone: 'info' | 'warn' | 'error'): void {
    this.flushUserChunk();
    this.entries.push({ kind: 'item', item: { kind: 'notice', text, tone } });
  }

  getOrCreateSubagent(id: string, title?: string, turn?: PromptTurn | null): SubagentState {
    const existing = this.subagentMap.get(id) ?? this.childSessionToSubagent.get(id);
    if (existing) {
      if (title && !existing.hasExplicitTitle) {
        existing.title = title;
      }
      return existing;
    }
    const state: SubagentState = {
      id,
      title: title || 'Subagent',
      hasExplicitTitle: false,
      model: null,
      effort: null,
      timeline: new TimelineCollector(),
      replyEntryIndex: null,
      hasToolResponseReply: false,
      tool: { status: 'pending', endedAt: null },
    };
    turn?.calls.add(state.tool);
    this.subagentMap.set(id, state);
    this.flushUserChunk();
    this.entries.push({ kind: 'subagentEntry', state });
    return state;
  }

  hasSubagent(id: string): boolean {
    return this.subagentMap.has(id) || this.childSessionToSubagent.has(id);
  }

  handleSessionUpdate(update: Record<string, unknown>, at: string, turn: PromptTurn | null): void {
    const claudeCode = getClaudeCodeMeta(update);
    const parentToolUseId =
      typeof claudeCode?.parentToolUseId === 'string'
        ? claudeCode.parentToolUseId
        : typeof update.parentToolCallId === 'string'
          ? update.parentToolCallId
          : null;
    if (parentToolUseId && this.subagentMap.has(parentToolUseId)) {
      const parent = this.subagentMap.get(parentToolUseId)!;
      parent.timeline.handleSessionUpdate(update, at, turn);
      return;
    }

    const sessionUpdate = update.sessionUpdate;
    if (typeof sessionUpdate !== 'string') {
      return;
    }

    switch (sessionUpdate) {
      case 'user_message_chunk': {
        const text = extractTextFromBlock(update.content);
        if (!text) {
          return;
        }
        const messageId = typeof update.messageId === 'string' ? update.messageId : null;
        if (
          this.pendingUserChunk &&
          (!this.pendingUserChunk.messageId || !messageId || this.pendingUserChunk.messageId === messageId)
        ) {
          this.pendingUserChunk.text += text;
        } else {
          this.flushUserChunk();
          this.pendingUserChunk = { text, at, messageId };
        }
        return;
      }
      case 'agent_message_chunk': {
        this.flushUserChunk();
        const text = extractTextFromBlock(update.content);
        if (!text) {
          return;
        }
        const messageId = typeof update.messageId === 'string' ? update.messageId : null;
        const last = this.entries[this.entries.length - 1];
        if (
          last &&
          last.kind === 'item' &&
          last.item.kind === 'assistant' &&
          (!last.messageId || !messageId || last.messageId === messageId)
        ) {
          last.item.text += text;
          if (!last.messageId && messageId) {
            last.messageId = messageId;
          }
          return;
        }
        this.entries.push({
          kind: 'item',
          item: { kind: 'assistant', text, at },
          messageId,
        });
        return;
      }
      case 'agent_thought_chunk': {
        this.flushUserChunk();
        const text = extractTextFromBlock(update.content);
        if (!text) {
          return;
        }
        const last = this.entries[this.entries.length - 1];
        if (last && last.kind === 'item' && last.item.kind === 'thought') {
          last.item.text += text;
          return;
        }
        this.entries.push({
          kind: 'item',
          item: { kind: 'thought', text },
        });
        return;
      }
      case 'subagent_update': {
        const childId = typeof update.sessionId === 'string' ? update.sessionId : '';
        if (!childId) {
          return;
        }
        const title =
          typeof update.title === 'string' && update.title
            ? update.title
            : typeof update.description === 'string' && update.description
              ? update.description
              : undefined;
        const state = this.getOrCreateSubagent(childId, title);
        if (title) {
          state.title = title;
        }
        this.childSessionToSubagent.set(childId, state);
        return;
      }
      case 'tool_call':
      case 'tool_call_update': {
        this.handleToolUpdate(update, at, turn);
        return;
      }
      case 'notice': {
        const title = typeof update.title === 'string' ? update.title : '';
        const description = typeof update.description === 'string' ? update.description : '';
        const text = title && description ? `${title}: ${description}` : title || description;
        if (!text) {
          return;
        }
        const severity = typeof update.severity === 'string' ? update.severity : 'info';
        const tone: 'info' | 'warn' | 'error' =
          severity === 'error' ? 'error' : severity === 'warning' || severity === 'warn' ? 'warn' : 'info';
        this.addNotice(text, tone);
        return;
      }
      default:
        return;
    }
  }

  private handleToolUpdate(update: Record<string, unknown>, at: string, turn: PromptTurn | null): void {
    const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
    if (!toolCallId) {
      return;
    }

    if (this.subagentMap.has(toolCallId) || isAgentToolUpdate(update)) {
      this.handleAgentToolUpdate(toolCallId, update, at, turn);
      return;
    }

    this.flushUserChunk();
    let entry = this.toolMap.get(toolCallId);
    if (!entry) {
      const initialTitle =
        typeof update.title === 'string' && update.title
          ? update.title
          : typeof update.name === 'string' && update.name
            ? update.name
            : 'Tool';
      const initialKind = typeof update.kind === 'string' && update.kind ? update.kind : 'other';
      const initialStatus = parseToolStatus(update.status) ?? 'pending';
      const call: ToolCallView = {
        id: toolCallId,
        title: initialTitle,
        kind: initialKind,
        status: initialStatus,
        input: update.rawInput !== undefined ? update.rawInput : null,
        output: '',
        startedAt: at,
        endedAt: initialStatus === 'completed' || initialStatus === 'failed' ? at : null,
      };
      entry = {
        kind: 'toolEntry',
        toolCallId,
        call,
        stage: false,
        stageId: null,
        stageOutput: '',
        exitCode: null,
        promptHeading: turn?.heading ?? null,
      };
      turn?.calls.add(call);
      this.toolMap.set(toolCallId, entry);
      this.entries.push(entry);
    }

    const call = entry.call;
    if (typeof update.title === 'string' && update.title) {
      call.title = update.title;
    }
    if (typeof update.kind === 'string' && update.kind) {
      call.kind = update.kind;
    }
    if (update.rawInput !== undefined) {
      call.input = update.rawInput;
    }
    const status = parseToolStatus(update.status);
    if (status && call.status !== 'stopped') {
      call.status = status;
      if ((status === 'completed' || status === 'failed') && call.endedAt === null) {
        call.endedAt = at;
      }
    }

    const claudeCode = getClaudeCodeMeta(update);
    if (update.rawOutput !== undefined) {
      call.output = extractRawOutputText(update.rawOutput);
    } else if (claudeCode && isRecord(claudeCode.toolResponse)) {
      const responseText = extractRawOutputText(claudeCode.toolResponse);
      if (responseText) {
        call.output = responseText;
      }
    } else if (
      Array.isArray(update.content) &&
      update.content.length > 0 &&
      (call.status === 'in_progress' || call.status === 'completed' || call.status === 'failed')
    ) {
      const contentText = extractToolContentText(update.content);
      if (contentText) {
        call.output = contentText;
      }
    }

    const commands = stageCommands(extractCommandString(call.input));
    if (commands.length) entry.stage = true;
    const terminal = this.terminalOutputs.observe(toolCallId, update, update.rawInput !== undefined && commands.length > 0);
    const output = extractUpdateOutputText(update);
    if (/^(?:stage_id|status|reason|fallback):/m.test(output)) entry.stageOutput = output;
    if (terminal?.output) {
      const summary = [entry.stageOutput, terminal.output].filter(Boolean).join('\n');
      const overflow = summary.length - MAX_TERMINAL_STAGE_SUMMARY;
      entry.stageOutput = overflow > 0 ? summary.slice(summary.indexOf('\n', overflow) + 1) : summary;
    }
    entry.exitCode =
      extractExitCodeFromUnknown(update.rawOutput) ??
      extractExitCodeFromUnknown(claudeCode?.toolResponse) ??
      terminal?.exitCode ??
      entry.exitCode ??
      extractExitCodeFromText(output);
    if (entry.stage) {
      const outputId = extractStageIdsFromOutput([output, terminal?.output].join('\n')).at(-1);
      const command = commands.find((item) => item.action !== 'run');
      entry.stageId = outputId ?? entry.stageId ?? command?.stageId ?? null;
    }
  }

  applyStageLink(link: StageLink): void {
    if (!link.toolCallId) return;
    const entry = this.toolMap.get(link.toolCallId);
    if (entry && entry.stageId !== 'none') {
      entry.stage = true;
      entry.stageId = link.stageId;
      return;
    }
    for (const subagent of this.subagentMap.values()) subagent.timeline.applyStageLink(link);
  }

  private handleAgentToolUpdate(
    toolCallId: string, update: Record<string, unknown>, at: string, turn: PromptTurn | null,
  ): void {
    const state = this.getOrCreateSubagent(toolCallId, undefined, turn);

    if (isRecord(update.rawInput) && typeof update.rawInput.description === 'string' && update.rawInput.description.trim()) {
      state.title = update.rawInput.description.trim();
      state.hasExplicitTitle = true;
    } else if (!state.hasExplicitTitle && typeof update.title === 'string' && update.title && update.title !== 'Task') {
      state.title = update.title;
    }

    if (Array.isArray(update.content)) {
      for (const block of update.content) {
        if (isRecord(block) && block.type === 'session' && typeof block.sessionId === 'string') {
          this.childSessionToSubagent.set(block.sessionId, state);
        }
      }
    }

    const claudeCode = getClaudeCodeMeta(update);
    const toolResponse = claudeCode && isRecord(claudeCode.toolResponse) ? claudeCode.toolResponse : null;
    if (toolResponse) {
      if (typeof toolResponse.resolvedModel === 'string' && toolResponse.resolvedModel) {
        state.model = toolResponse.resolvedModel;
      }
      const responseText = extractTextFromBlocks(toolResponse.content);
      if (responseText && (state.replyEntryIndex !== null || !state.timeline.hasAssistantMessage())) {
        state.hasToolResponseReply = true;
        state.timeline.setOrReplaceAgentReply(state, responseText, at);
      }
    }

    const status = parseToolStatus(update.status);
    if (status && state.tool.status !== 'stopped') {
      state.tool.status = status;
      if (status === 'completed' || status === 'failed') state.tool.endedAt ??= at;
    }
    if ((status === 'completed' || status === 'failed') && !state.hasToolResponseReply) {
      const fallbackText = extractToolContentText(update.content) || extractRawOutputText(update.rawOutput);
      if (fallbackText && (state.replyEntryIndex !== null || !state.timeline.hasAssistantMessage())) {
        state.timeline.setOrReplaceAgentReply(state, fallbackText, at);
      }
    }
  }

  hasAssistantMessage(): boolean {
    return this.entries.some((entry) => entry.kind === 'item' && entry.item.kind === 'assistant');
  }

  private setOrReplaceAgentReply(state: SubagentState, text: string, at: string): void {
    this.flushUserChunk();
    if (state.replyEntryIndex !== null) {
      const existing = this.entries[state.replyEntryIndex];
      if (existing && existing.kind === 'item' && existing.item.kind === 'assistant') {
        existing.item.text = text;
        return;
      }
    }
    state.replyEntryIndex = this.entries.length;
    this.entries.push({ kind: 'item', item: { kind: 'assistant', text, at } });
  }

  private flushUserChunk(): void {
    if (!this.pendingUserChunk) {
      return;
    }
    const { text, at } = this.pendingUserChunk;
    this.pendingUserChunk = null;
    if (text && !this.promptTexts.has(text)) {
      this.entries.push({ kind: 'item', item: { kind: 'user', text, at } });
    }
  }

  finalize(): ChatItem[] {
    this.flushUserChunk();
    const rawItems: ChatItem[] = [];
    for (const entry of this.entries) {
      if (entry.kind === 'item') {
        rawItems.push(entry.item);
      } else if (entry.kind === 'turnEnd') {
        if (entry.turn.stopped) rawItems.push({ kind: 'stopped' });
      } else if (entry.kind === 'toolEntry') {
        if (entry.stage) {
          const { call, stageOutput, exitCode, promptHeading, toolCallId, stageId } = entry;
          rawItems.push({
            kind: 'stage', stageId, toolCallId,
            callMeta: {
              toolCallId,
              command: extractCommandString(call.input),
              status: call.status,
              output: stageOutput || call.output,
              exitCode,
              fallbacks: extractFallbackLines(stageOutput),
              statusLine: STAGE_STATUS_LINE_RE.exec(stageOutput)?.[1]?.trim() ?? null,
              promptHeading,
              startedAt: call.startedAt,
              endedAt: call.endedAt,
            },
          });
        } else {
          rawItems.push({ kind: 'tool', call: entry.call });
        }
      } else {
        rawItems.push({
          kind: 'subagent',
          id: entry.state.id,
          title: entry.state.title,
          model: entry.state.model,
          effort: null,
          ...(entry.state.tool.status === 'stopped' ? { stopped: true } : {}),
          items: entry.state.timeline.finalize(),
        });
      }
    }
    return groupReadOnlyTools(rawItems);
  }
}

function formatDisconnectNotice(payload: Record<string, unknown>): string {
  const details: string[] = [];
  if (typeof payload.code === 'number') {
    details.push(`exit ${payload.code}`);
  } else if (typeof payload.signal === 'string' && payload.signal) {
    details.push(payload.signal);
  }
  const header = details.length > 0 ? `Agent disconnected (${details.join(', ')})` : 'Agent disconnected';
  if (Array.isArray(payload.stderrTail)) {
    const lines = payload.stderrTail.filter((line): line is string => typeof line === 'string' && line.length > 0);
    if (lines.length > 0) {
      return `${header}\n${lines.slice(-5).join('\n')}`;
    }
  }
  return header;
}

const noModes: readonly ModeOption[] = [];
const timelineCache = new WeakMap<LoggedEvent[], WeakMap<readonly ModeOption[], ChatItem[]>>();

export function buildTimeline(events: LoggedEvent[], modes: readonly ModeOption[] = noModes): ChatItem[] {
  let byModes = timelineCache.get(events);
  if (!byModes) {
    byModes = new WeakMap();
    timelineCache.set(events, byModes);
  }
  const cached = byModes.get(modes);
  if (cached) return cached;
  const root = new TimelineCollector();
  let rootSessionId: string | null = null;
  const pendingLoadIds = new Set<string | number>();
  const promptTurns = new Map<string | number, PromptTurn>();
  let activeTurn: PromptTurn | null = null;
  const stageLinks = new Map<string, StageLink>();

  for (const event of events) {
    const payload = event.payload;
    if (!isRecord(payload)) {
      continue;
    }

    if (event.dir === 'out') {
      if (event.kind === 'session/load') {
        if (activeTurn) root.endTurn(activeTurn);
        activeTurn = null;
        promptTurns.clear();
        root.expirePendingPermissions();
        if (typeof payload.id === 'string' || typeof payload.id === 'number') {
          pendingLoadIds.add(payload.id);
        }
        if (isRecord(payload.params) && typeof payload.params.sessionId === 'string') {
          rootSessionId = payload.params.sessionId;
        }
        continue;
      }

      if (event.kind === 'session/prompt' && isRecord(payload.params)) {
        if (activeTurn) root.endTurn(activeTurn);
        if (typeof payload.params.sessionId === 'string' && rootSessionId === null) {
          rootSessionId = payload.params.sessionId;
        }
        const text = extractTextFromBlocks(payload.params.prompt);
        const attachments = extractAttachmentRefs(payload.params._attachments);
        activeTurn = {
          calls: new Set(),
          heading: text.match(/^#{1,6}[ \t]+(.+)$/m)?.[1]?.trim() ?? null,
          prompt: text || attachments.length > 0 ? root.addOutgoingPrompt(text, event.at, attachments) : null,
          stopped: false,
        };
        if (typeof payload.id === 'string' || typeof payload.id === 'number') {
          promptTurns.set(payload.id, activeTurn);
        }
        continue;
      }

      if (event.kind === 'rpc.result') {
        const rpcId =
          typeof payload.id === 'string' || typeof payload.id === 'number' ? String(payload.id) : null;
        if (rpcId && isRecord(payload.result) && 'outcome' in payload.result) {
          root.resolvePermissionByRpcId(rpcId, payload.result.outcome);
        }
      }
      continue;
    }

    if (event.dir === 'app') {
      if (event.kind === 'stage.linked') {
        const link = stageLinkFromPayload(payload);
        if (link) stageLinks.set(link.stageId, link);
      } else if (event.kind === 'status') {
        if (payload.status === 'error' && typeof payload.message === 'string' && payload.message) {
          root.addNotice(payload.message, 'error');
        } else if (payload.status === 'disconnected') {
          root.expirePendingPermissions();
          root.addNotice(formatDisconnectNotice(payload), 'error');
        }
      } else if (event.kind === 'mode') {
        if (isCoordinatorMode(payload.mode)) {
          const label = modes.find((option) => option.mode === payload.mode)?.label ?? payload.mode;
          if (payload.source === 'user') {
            const text = payload.deferred === true
              ? `Mode will be ${label} when the session reconnects`
              : `Mode set to ${label}`;
            root.addNotice(text, 'info');
          } else if (payload.source === 'agent') {
            root.addNotice(`The coordinator switched the mode to ${label}`, 'info');
          }
        }
      } else if (event.kind === 'permission.request' && typeof payload.permissionId === 'string') {
        root.addOrUpdateAppPermissionRequest(payload.permissionId, payload.toolCall, payload.options, payload.rule);
      } else if (event.kind === 'permission.auto' && typeof payload.permissionId === 'string') {
        root.addOrUpdateAppPermissionAuto(
          payload.permissionId,
          typeof payload.ruleId === 'string' ? payload.ruleId : null,
          typeof payload.optionId === 'string' ? payload.optionId : null,
          payload.toolCall,
          payload.options,
        );
      } else if (event.kind === 'permission.answered' && typeof payload.permissionId === 'string') {
        const state: PermissionItemState =
          payload.outcome === 'selected'
            ? 'selected'
            : payload.outcome === 'expired'
              ? 'expired'
              : 'cancelled';
        root.resolvePermissionById(
          payload.permissionId,
          state,
          typeof payload.optionId === 'string' ? payload.optionId : null,
          typeof payload.rulePattern === 'string' ? payload.rulePattern : null,
        );
        if (typeof payload.ruleError === 'string') {
          root.addNotice(`Could not save the permission rule: ${payload.ruleError}`, 'error');
        }
      } else if (event.kind === 'permission.expired' && typeof payload.permissionId === 'string') {
        root.resolvePermissionById(payload.permissionId, 'expired', null);
      }
      continue;
    }

    if (event.kind === 'rpc.result') {
      if (typeof payload.id === 'string' || typeof payload.id === 'number') {
        pendingLoadIds.delete(payload.id);
        const turn = promptTurns.get(payload.id);
        if (turn) {
          promptTurns.delete(payload.id);
          if (isRecord(payload.result) && payload.result.stopReason === 'cancelled') {
            turn.stopped = true;
            for (const call of turn.calls) {
              if (call.status === 'pending' || call.status === 'in_progress') {
                call.status = 'stopped';
                call.endedAt = event.at;
              }
            }
            if (turn === activeTurn) root.expirePendingPermissions();
          }
          if (turn === activeTurn) {
            root.endTurn(turn);
            activeTurn = null;
          }
        }
      }
      if (isRecord(payload.result) && typeof payload.result.sessionId === 'string') {
        rootSessionId = payload.result.sessionId;
      }
      continue;
    }

    if (event.kind === 'rpc.error') {
      const message = isRecord(payload.error) && typeof payload.error.message === 'string'
        ? payload.error.message.trim() : '';
      if (typeof payload.id === 'string' || typeof payload.id === 'number') {
        pendingLoadIds.delete(payload.id);
        const turn = promptTurns.get(payload.id);
        if (turn?.prompt) {
          turn.prompt.failure = message || 'The coordinator could not complete the prompt.';
        }
        if (turn && turn === activeTurn) {
          root.endTurn(turn);
          activeTurn = null;
        }
        promptTurns.delete(payload.id);
      }
      if (message) root.addNotice(message, 'error');
      continue;
    }

    if (event.kind === 'session/request_permission') {
      const rpcId =
        typeof payload.id === 'string' || typeof payload.id === 'number' ? String(payload.id) : null;
      const params = isRecord(payload.params) ? payload.params : null;
      root.addIncomingPermission(rpcId, params?.toolCall ?? null, params?.options);
      continue;
    }

    if (event.kind === 'session/update' && isRecord(payload.params) && isRecord(payload.params.update)) {
      if (pendingLoadIds.size > 0) {
        continue;
      }
      const updateSessionId = typeof payload.params.sessionId === 'string' ? payload.params.sessionId : null;
      const update = payload.params.update;
      if (rootSessionId !== null && updateSessionId !== null && updateSessionId !== rootSessionId) {
        const subagent = root.getOrCreateSubagent(updateSessionId, undefined, activeTurn);
        subagent.timeline.handleSessionUpdate(update, event.at, activeTurn);
      } else {
        root.handleSessionUpdate(update, event.at, activeTurn);
      }
    }
  }

  for (const link of stageLinks.values()) root.applyStageLink(link);
  const items = root.finalize();
  byModes.set(modes, items);
  return items;
}

export function extractAvailableCommands(events: LoggedEvent[]): AvailableCommandItem[] {
  let latest: AvailableCommandItem[] = [];
  for (const event of events) {
    if (event.dir !== 'in' || event.kind !== 'session/update' || !isRecord(event.payload)) {
      continue;
    }
    const params = event.payload.params;
    if (!isRecord(params) || !isRecord(params.update)) {
      continue;
    }
    const update = params.update;
    if (update.sessionUpdate !== 'available_commands_update' || !Array.isArray(update.availableCommands)) {
      continue;
    }
    const parsed: AvailableCommandItem[] = [];
    for (const cmd of update.availableCommands) {
      if (!isRecord(cmd) || typeof cmd.name !== 'string' || !cmd.name) {
        continue;
      }
      const description = typeof cmd.description === 'string' ? cmd.description : '';
      const inputHint =
        isRecord(cmd.input) && typeof cmd.input.hint === 'string' ? cmd.input.hint : null;
      parsed.push({ name: cmd.name, description, inputHint });
    }
    latest = parsed;
  }
  return latest;
}

export function supportsPromptQueueing(events: LoggedEvent[]): boolean {
  let supported = false;
  for (const event of events) {
    if (event.dir !== 'in' || event.kind !== 'rpc.result' || !isRecord(event.payload)) {
      continue;
    }
    const result = event.payload.result;
    if (!isRecord(result) || !isRecord(result.agentCapabilities)) {
      continue;
    }
    const capMeta = result.agentCapabilities._meta;
    if (isRecord(capMeta) && isRecord(capMeta.claudeCode) && capMeta.claudeCode.promptQueueing === true) {
      supported = true;
    } else {
      supported = false;
    }
  }
  return supported;
}

function extractExitCodeFromUnknown(value: unknown): number | null {
  if (!isRecord(value)) {
    return null;
  }
  for (const key of ['exitCode', 'exit_code', 'code']) {
    const candidate = value[key];
    if (typeof candidate === 'number' && Number.isInteger(candidate)) {
      return candidate;
    }
  }
  return null;
}

function extractExitCodeFromText(text: string): number | null {
  const match = EXIT_CODE_TEXT_RE.exec(text);
  if (!match?.[1]) {
    return null;
  }
  const parsed = Number(match[1]);
  return Number.isInteger(parsed) ? parsed : null;
}

function extractFallbackLines(text: string): string[] {
  const lines: string[] = [];
  STAGE_FALLBACK_LINE_RE.lastIndex = 0;
  let match = STAGE_FALLBACK_LINE_RE.exec(text);
  while (match) {
    if (match[1]) {
      lines.push(`fallback: ${match[1].trim()}`);
    }
    match = STAGE_FALLBACK_LINE_RE.exec(text);
  }
  return lines;
}
