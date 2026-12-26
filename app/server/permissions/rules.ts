import fs from 'node:fs';
import path from 'node:path';
import {
  isActivePermissionRule,
  type ActivePermissionRuleKind,
  type PermissionRule,
  type PermissionRuleKind,
} from '../../shared/types.js';

export type { PermissionRule, PermissionRuleKind };

export type SavableRule = Omit<PermissionRule, 'id' | 'createdAt' | 'kind'> & { kind: ActivePermissionRuleKind };

export interface ToolCallFiles {
  rawInputPaths: string[];
  locationPaths: string[];
  diffPaths: string[];
}

export interface PermissionRequestInfo {
  repo: string;
  checkoutPath?: string;
  toolCall?: unknown;
  earlierFiles?: Partial<ToolCallFiles>;
  kind?: string;
  command?: string;
  meta?: unknown;
}

// Reject chaining, background jobs, pipes, expansion, escapes, redirects and newlines.
const UNSAFE_SHELL_RE = /[;&|$`\\<>\r\n]/;
// Match a leading shell variable assignment such as FOO=1.
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
// Match python, python3 and versioned names such as python3.12.
const PYTHON_RE = /^python[0-9.]*$/;
// Match quotes, globs and grouping that the shell rewrites before it runs a command.
const SHELL_REWRITE_RE = /['"*?[\]{}()!]/;

const EXACT_ONLY_COMMANDS = new Set([
  'bash', 'sh', 'zsh', 'fish', 'dash', 'ksh', 'csh', 'tcsh',
  'node', 'deno', 'bun', 'ruby', 'perl', 'php', 'osascript',
  'rm', 'rmdir', 'unlink', 'dd', 'shred',
  'xargs', 'env', 'sudo', 'doas', 'eval', 'exec', 'ssh', 'source', '.',
  'command', 'builtin', 'nohup', 'nice', 'time', 'timeout', 'caffeinate',
]);
const FILE_PATH_KEYS = ['file_path', 'path', 'TargetFile', 'AbsolutePath', 'filePath', 'move_path'];
const FIND_ACTION_FLAGS = new Set(['-exec', '-execdir', '-ok', '-okdir', '-delete']);
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);
export const DEFAULT_PROTECTED_NAMES: readonly string[] = [
  '.git', '.claude', '.codex', '.gemini', '.opencode', '.agents', '.agent', '_agents', '_agent', '.aws',
  '.mcp.json', 'opencode.json', 'opencode.jsonc', '.cursor',
];
// Split command strings on whitespace runs.
const WHITESPACE_RE = /\s+/;
// Escape regex metacharacters in literal glob segments.
const REGEX_META_RE = /[.+^${}()|[\]\\]/g;

export interface RuleOptions {
  protectedNames?: readonly string[];
}

export async function readProtectedNames(aiHome: string | null): Promise<readonly string[]> {
  if (!aiHome) {
    return DEFAULT_PROTECTED_NAMES;
  }
  try {
    const text = await fs.promises.readFile(path.join(aiHome, 'config', 'protected-paths'), 'utf8');
    const names = text.split('\n').map((line) => line.trim()).filter(Boolean);
    return names.length > 0 ? names : DEFAULT_PROTECTED_NAMES;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return DEFAULT_PROTECTED_NAMES;
    }
    throw err;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function hasUnsafeShellSyntax(command: string): boolean {
  return UNSAFE_SHELL_RE.test(command);
}

export function normalizeRealPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const tail: string[] = [];
  let current = resolved;

  while (true) {
    try {
      const real = fs.realpathSync(current);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function toPosixPath(value: string): string {
  return value.replaceAll('\\', '/');
}

function stripLeadingDotSlash(value: string): string {
  let out = value;
  while (out.startsWith('./')) {
    out = out.slice(2);
  }
  return out;
}

export function extractToolCommand(toolCall: unknown): string | null {
  if (!isRecord(toolCall)) {
    return null;
  }
  for (const source of [toolCall.rawInput, toolCall.args]) {
    if (!isRecord(source)) {
      continue;
    }
    if (typeof source.command === 'string' && source.command.trim()) {
      return source.command;
    }
    if (typeof source.CommandLine === 'string' && source.CommandLine.trim()) {
      return source.CommandLine;
    }
    if (typeof source.cmd === 'string' && source.cmd.trim()) {
      return source.cmd;
    }
  }
  return null;
}

function uniqueNonEmptyPaths(candidates: unknown[]): string[] {
  const paths = candidates
    .filter((candidate): candidate is string => typeof candidate === 'string')
    .map((candidate) => candidate.trim())
    .filter(Boolean);
  return [...new Set(paths)];
}

function rawInputFilePaths(toolCall: Record<string, unknown>): string[] {
  return uniqueNonEmptyPaths(
    [toolCall.rawInput, toolCall.args].filter(isRecord).flatMap((source) => FILE_PATH_KEYS.map((key) => source[key])),
  );
}

function listedPaths(entries: unknown, include: (entry: Record<string, unknown>) => boolean): string[] {
  return Array.isArray(entries) ? uniqueNonEmptyPaths(entries.filter(isRecord).filter(include).map((entry) => entry.path)) : [];
}

export function reportedToolCallFiles(toolCall: unknown): Partial<ToolCallFiles> {
  if (!isRecord(toolCall)) {
    return {};
  }
  return {
    ...('rawInput' in toolCall || 'args' in toolCall ? { rawInputPaths: rawInputFilePaths(toolCall) } : {}),
    ...('locations' in toolCall ? { locationPaths: listedPaths(toolCall.locations, () => true) } : {}),
    ...('content' in toolCall ? { diffPaths: listedPaths(toolCall.content, (block) => block.type === 'diff') } : {}),
  };
}

function mergeToolCallFiles(...reports: Array<Partial<ToolCallFiles> | undefined>): ToolCallFiles {
  return Object.assign({ rawInputPaths: [], locationPaths: [], diffPaths: [] }, ...reports);
}

function normalizeKind(rawKind: string | undefined): PermissionRuleKind {
  if (rawKind === 'execute') {
    return 'execute';
  }
  if (rawKind === 'edit') {
    return 'edit';
  }
  return 'other';
}

const EXTRA_PERMISSION_INPUT_KEYS = ['url', 'additionalPermissions', 'permissions', 'networkApprovalContext'] as const;
const EXTRA_PERMISSION_PROMPT_TITLES = new Set(['Allow network access?', 'Grant permissions?']);
// Match Codex non-HTTP network approval titles such as "tcp network access to example.com".
const NETWORK_TITLE_RE = /^\S+ network access to \S+$/;
// Match Codex network approval text blocks such as "tcp access to example.com".
const NETWORK_CONTENT_RE = /^\S+ access to \S+$/;

function hasNetworkContentBlock(content: unknown): boolean {
  if (!Array.isArray(content)) {
    return false;
  }
  return content.some((entry) => {
    if (!isRecord(entry) || !isRecord(entry.content)) {
      return false;
    }
    return entry.type === 'content' && entry.content.type === 'text' &&
      typeof entry.content.text === 'string' && NETWORK_CONTENT_RE.test(entry.content.text);
  });
}

function requestsExtraExecutePermissions(toolCall: unknown, meta?: unknown): boolean {
  if (isRecord(toolCall)) {
    for (const source of [toolCall.rawInput, toolCall.args]) {
      if (!isRecord(source)) {
        continue;
      }
      if (EXTRA_PERMISSION_INPUT_KEYS.some((key) => source[key] !== undefined && source[key] !== null)) {
        return true;
      }
    }
    if (typeof toolCall.title === 'string' && NETWORK_TITLE_RE.test(toolCall.title) && hasNetworkContentBlock(toolCall.content)) {
      return true;
    }
  }
  if (isRecord(meta) && isRecord(meta.permission_prompt) && typeof meta.permission_prompt.title === 'string') {
    return EXTRA_PERMISSION_PROMPT_TITLES.has(meta.permission_prompt.title);
  }
  return false;
}

function resolveRequestDetails(request: PermissionRequestInfo): {
  kind: PermissionRuleKind;
  command: string | null;
  files: ToolCallFiles;
} {
  const toolCall = request.toolCall;
  const rawKind = request.kind ?? (isRecord(toolCall) && typeof toolCall.kind === 'string' ? toolCall.kind : undefined);
  const kind = normalizeKind(rawKind);
  const files = mergeToolCallFiles(request.earlierFiles, reportedToolCallFiles(toolCall));
  if (kind === 'execute' && requestsExtraExecutePermissions(toolCall, request.meta)) {
    return { kind: 'other', command: null, files };
  }
  const command = request.command ?? extractToolCommand(toolCall);
  return { kind, command, files };
}

function isInsidePath(targetPath: string, realBase: string): boolean {
  const rel = toPosixPath(path.relative(realBase, normalizeRealPath(targetPath)));
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel));
}

function requestBasePath(request: PermissionRequestInfo): string {
  return request.checkoutPath ?? request.repo;
}

function isGuardedEditPath(rel: string, options: RuleOptions | undefined): boolean {
  const names = new Set((options?.protectedNames ?? DEFAULT_PROTECTED_NAMES).map((name) => name.toLowerCase()));
  return rel.split('/').some((segment) => segment.startsWith('.') || names.has(segment.toLowerCase()));
}

function relativeToCheckout(filePath: string, basePath: string): string | null {
  if (!filePath.trim() || !basePath.trim()) {
    return null;
  }
  const realBase = normalizeRealPath(basePath);
  const resolvedTarget = path.isAbsolute(filePath)
    ? normalizeRealPath(filePath)
    : normalizeRealPath(path.resolve(realBase, filePath));
  const rel = toPosixPath(path.relative(realBase, resolvedTarget));
  if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
    return null;
  }
  return stripLeadingDotSlash(rel);
}

function hasUnreportedChange(files: ToolCallFiles): boolean {
  const changedPaths = new Set([...files.rawInputPaths, ...files.diffPaths]);
  return files.locationPaths.length > changedPaths.size;
}

function allFilePaths(files: ToolCallFiles): string[] {
  return uniqueNonEmptyPaths([...files.rawInputPaths, ...files.locationPaths, ...files.diffPaths]);
}

function checkoutRelativeEditPaths(
  files: ToolCallFiles,
  request: PermissionRequestInfo,
  options: RuleOptions | undefined,
): string[] | null {
  const filePaths = allFilePaths(files);
  if (filePaths.length === 0 || hasUnreportedChange(files)) {
    return null;
  }
  const rels: string[] = [];
  for (const filePath of filePaths) {
    const rel = relativeToCheckout(filePath, requestBasePath(request));
    if (!rel || isGuardedEditPath(rel, options)) {
      return null;
    }
    rels.push(rel);
  }
  return rels;
}

function editPatternFor(rel: string, options: RuleOptions | undefined): string {
  const dir = path.posix.dirname(rel);
  return dir === '.' || dir === '' || isGuardedEditPath(rel, options) ? rel : `${dir}/**`;
}

function editPatternCovering(rels: string[], options: RuleOptions | undefined): string {
  const covers = (pattern: string): boolean => {
    const glob = compileGlob(pattern);
    return rels.every((rel) => glob.test(rel));
  };
  return rels.map((rel) => editPatternFor(rel, options)).find(covers) ?? '';
}

function compileGlob(pattern: string): RegExp {
  const normalized = stripLeadingDotSlash(toPosixPath(pattern.trim()));
  let regexSource = '^';
  let i = 0;

  while (i < normalized.length) {
    if (normalized.startsWith('**/', i)) {
      regexSource += '(?:.*/)?';
      i += 3;
      continue;
    }
    if (normalized.startsWith('/**', i) && i + 3 === normalized.length) {
      regexSource += '/.*';
      i += 3;
      continue;
    }
    if (normalized.startsWith('**', i)) {
      regexSource += '.*';
      i += 2;
      continue;
    }
    const ch = normalized[i]!;
    if (ch === '*') {
      regexSource += '[^/]*';
    } else if (ch === '?') {
      regexSource += '[^/]';
    } else {
      regexSource += ch.replace(REGEX_META_RE, '\\$&');
    }
    i += 1;
  }

  regexSource += '$';
  return new RegExp(regexSource);
}

function commandWords(command: string): string[] {
  const trimmed = command.trim();
  if (!trimmed) {
    return [];
  }
  return trimmed.split(WHITESPACE_RE).filter((word) => word.length > 0);
}

function isGitProgram(word: string | undefined): boolean {
  return word !== undefined && path.posix.basename(word) === 'git';
}

function withoutCheckoutGitDirectories(words: string[], basePath: string): string[] {
  if (!isGitProgram(words[0]) || !basePath.trim()) {
    return words;
  }
  const realBase = normalizeRealPath(basePath);
  let cwd = realBase;
  let index = 1;
  while (words[index] === '-C' && words[index + 1] !== undefined) {
    const next = path.resolve(cwd, words[index + 1]!);
    if (!isInsidePath(next, realBase)) {
      break;
    }
    cwd = next;
    index += 2;
  }
  return [words[0]!, ...words.slice(index)];
}

function hasGitSubcommand(words: string[]): boolean {
  let index = 1;
  while (index < words.length && words[index]!.startsWith('-')) {
    index += GIT_VALUE_OPTIONS.has(words[index]!) ? 2 : 1;
  }
  return index < words.length;
}

function isUsableCommandPattern(pattern: string): boolean {
  const words = commandWords(pattern);
  return words.length > 0 && (!isGitProgram(words[0]) || hasGitSubcommand(words));
}

function commandPrefix(words: string[]): string[] {
  const first = words[1];
  return first === undefined || first.startsWith('-') ? words : words.slice(0, 2);
}

function isGitConfigOverride(word: string): boolean {
  return word === '-c' || word === '--config-env' || word.startsWith('--config-env=');
}

export function requiresExactCommandRule(command: string): boolean {
  const words = commandWords(command);
  const first = words[0];
  if (first === undefined) {
    return false;
  }
  if (ENV_ASSIGNMENT_RE.test(first) || SHELL_REWRITE_RE.test(command)) {
    return true;
  }
  const program = path.posix.basename(first);
  if (EXACT_ONLY_COMMANDS.has(program) || PYTHON_RE.test(program)) {
    return true;
  }
  const args = words.slice(1);
  if (program === 'find') {
    return args.some((word) => FIND_ACTION_FLAGS.has(word));
  }
  if (program === 'git') {
    return args.some(isGitConfigOverride);
  }
  return false;
}

export function ruleFor(request: PermissionRequestInfo, options?: RuleOptions): Omit<PermissionRule, 'id' | 'createdAt'> {
  const details = resolveRequestDetails(request);

  if (details.kind === 'execute') {
    const command = details.command ?? '';
    const words = withoutCheckoutGitDirectories(commandWords(command), requestBasePath(request));
    return {
      repo: request.repo,
      kind: 'execute',
      pattern: (requiresExactCommandRule(command) ? words : commandPrefix(words)).join(' '),
    };
  }

  if (details.kind === 'edit') {
    const rels = allFilePaths(details.files).map((filePath) => relativeToCheckout(filePath, requestBasePath(request)));
    const insideRels = rels.filter((rel): rel is string => rel !== null);
    return {
      repo: request.repo,
      kind: 'edit',
      pattern: insideRels.length === rels.length ? editPatternCovering(insideRels, options) : '',
    };
  }

  return {
    repo: request.repo,
    kind: 'other',
    pattern: '',
  };
}

export function savableRuleFor(
  request: PermissionRequestInfo,
  options?: RuleOptions,
): SavableRule | null {
  if (!request.repo) {
    return null;
  }
  const derived = ruleFor(request, options);
  if (!derived.pattern.trim() || !isActivePermissionRule(derived)) {
    return null;
  }
  if (derived.kind === 'execute') {
    const command = resolveRequestDetails(request).command ?? '';
    if (hasUnsafeShellSyntax(command) || !isUsableCommandPattern(derived.pattern)) {
      return null;
    }
  }
  if (derived.kind === 'edit' && !checkoutRelativeEditPaths(resolveRequestDetails(request).files, request, options)) {
    return null;
  }
  return derived;
}

export function matches(rule: PermissionRule, request: PermissionRequestInfo, options?: RuleOptions): boolean {
  if (!rule.repo || !request.repo) {
    return false;
  }
  if (normalizeRealPath(rule.repo) !== normalizeRealPath(request.repo)) {
    return false;
  }

  const details = resolveRequestDetails(request);
  if (rule.kind !== details.kind || !isActivePermissionRule(rule)) {
    return false;
  }

  if (rule.kind === 'execute') {
    const command = details.command;
    if (!command || !command.trim() || hasUnsafeShellSyntax(command)) {
      return false;
    }
    if (!isUsableCommandPattern(rule.pattern) || hasUnsafeShellSyntax(rule.pattern)) {
      return false;
    }
    const prefixWords = commandWords(rule.pattern);
    const actualWords = withoutCheckoutGitDirectories(commandWords(command), requestBasePath(request));
    if (prefixWords.length === 0 || actualWords.length < prefixWords.length) {
      return false;
    }
    if (requiresExactCommandRule(command) && actualWords.length !== prefixWords.length) {
      return false;
    }
    for (let i = 0; i < prefixWords.length; i += 1) {
      if (actualWords[i] !== prefixWords[i]) {
        return false;
      }
    }
    return true;
  }

  if (rule.kind === 'edit') {
    const rels = checkoutRelativeEditPaths(details.files, request, options);
    if (!rule.pattern.trim() || !rels) {
      return false;
    }
    const glob = compileGlob(rule.pattern);
    return rels.every((rel) => glob.test(rel));
  }

  return false;
}
