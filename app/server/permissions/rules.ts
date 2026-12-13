import fs from 'node:fs';
import path from 'node:path';
import type { PermissionRule, PermissionRuleKind } from '../../shared/types.js';

export type { PermissionRule, PermissionRuleKind };

export interface PermissionRequestInfo {
  repo: string;
  checkoutPath?: string;
  toolCall?: unknown;
  kind?: string;
  title?: string;
  command?: string;
  filePath?: string;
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
const FIND_ACTION_FLAGS = new Set(['-exec', '-execdir', '-ok', '-okdir', '-delete']);
// Split command strings on whitespace runs.
const WHITESPACE_RE = /\s+/;
// Escape regex metacharacters in literal glob segments.
const REGEX_META_RE = /[.+^${}()|[\]\\]/g;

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

export function extractToolFilePath(toolCall: unknown): string | null {
  if (!isRecord(toolCall)) {
    return null;
  }
  for (const source of [toolCall.rawInput, toolCall.args]) {
    if (!isRecord(source)) {
      continue;
    }
    for (const key of ['file_path', 'path', 'TargetFile', 'AbsolutePath', 'filePath']) {
      const candidate = source[key];
      if (typeof candidate === 'string' && candidate.trim()) {
        return candidate.trim();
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

function extractToolTitle(toolCall: unknown): string {
  if (!isRecord(toolCall)) {
    return '';
  }
  if (typeof toolCall.title === 'string' && toolCall.title.trim()) {
    return toolCall.title.trim();
  }
  if (typeof toolCall.name === 'string' && toolCall.name.trim()) {
    return toolCall.name.trim();
  }
  return '';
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

function resolveRequestDetails(request: PermissionRequestInfo): {
  kind: PermissionRuleKind;
  title: string;
  command: string | null;
  filePath: string | null;
} {
  const toolCall = request.toolCall;
  const rawKind = request.kind ?? (isRecord(toolCall) && typeof toolCall.kind === 'string' ? toolCall.kind : undefined);
  const kind = normalizeKind(rawKind);
  const title = (request.title ?? extractToolTitle(toolCall)).trim();
  const rawCommand = request.command ?? extractToolCommand(toolCall);
  const command = rawCommand ?? (kind === 'execute' && title ? title : null);
  const filePath = request.filePath ?? extractToolFilePath(toolCall);
  return { kind, title, command, filePath };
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

export function ruleFor(request: PermissionRequestInfo): Omit<PermissionRule, 'id' | 'createdAt'> {
  const details = resolveRequestDetails(request);

  if (details.kind === 'execute') {
    const command = details.command ?? '';
    const words = commandWords(command);
    return {
      repo: request.repo,
      kind: 'execute',
      pattern: (requiresExactCommandRule(command) ? words : words.slice(0, 2)).join(' '),
    };
  }

  if (details.kind === 'edit') {
    const basePath = request.checkoutPath ?? request.repo;
    const rel = details.filePath ? relativeToCheckout(details.filePath, basePath) : null;
    if (!rel) {
      return {
        repo: request.repo,
        kind: 'edit',
        pattern: details.filePath ? toPosixPath(details.filePath.trim()) : details.title,
      };
    }
    const dir = path.posix.dirname(rel);
    return {
      repo: request.repo,
      kind: 'edit',
      pattern: dir === '.' || dir === '' ? '**' : `${dir}/**`,
    };
  }

  return {
    repo: request.repo,
    kind: 'other',
    pattern: details.title,
  };
}

export function savableRuleFor(request: PermissionRequestInfo): Omit<PermissionRule, 'id' | 'createdAt'> | null {
  if (!request.repo) {
    return null;
  }
  const derived = ruleFor(request);
  if (!derived.pattern.trim()) {
    return null;
  }
  if (derived.kind === 'execute' && hasUnsafeShellSyntax(resolveRequestDetails(request).command ?? '')) {
    return null;
  }
  return derived;
}

export function matches(rule: PermissionRule, request: PermissionRequestInfo): boolean {
  if (!rule.repo || !request.repo) {
    return false;
  }
  if (normalizeRealPath(rule.repo) !== normalizeRealPath(request.repo)) {
    return false;
  }

  const details = resolveRequestDetails(request);
  if (rule.kind !== details.kind) {
    return false;
  }

  if (rule.kind === 'execute') {
    const command = details.command;
    if (!command || !command.trim() || hasUnsafeShellSyntax(command)) {
      return false;
    }
    if (!rule.pattern.trim() || hasUnsafeShellSyntax(rule.pattern)) {
      return false;
    }
    const prefixWords = commandWords(rule.pattern);
    const actualWords = commandWords(command);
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
    if (!rule.pattern.trim() || !details.filePath) {
      return false;
    }
    const basePath = request.checkoutPath ?? request.repo;
    const rel = relativeToCheckout(details.filePath, basePath);
    if (!rel) {
      return false;
    }
    return compileGlob(rule.pattern).test(rel);
  }

  return rule.pattern.length > 0 && rule.pattern === details.title;
}
