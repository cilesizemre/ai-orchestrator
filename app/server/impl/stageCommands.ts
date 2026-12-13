export type StageCommand =
  | { action: 'run' }
  | { action: 'resume'; stageId: string | null }
  | { action: 'workspace'; stageId: string | null; operation: string | null };

export interface StageLink {
  stageId: string;
  toolCallId: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function isValidStageId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) && !id.includes('..') && id !== 'none';
}

export function stageLinkFromPayload(payload: unknown): StageLink | null {
  const record = asRecord(payload);
  if (!record || typeof record.stageId !== 'string' || !isValidStageId(record.stageId)) return null;
  if (record.toolCallId !== null && typeof record.toolCallId !== 'string') return null;
  return { stageId: record.stageId, toolCallId: record.toolCallId };
}

export function extractCommandString(rawInput: unknown): string | null {
  const input = asRecord(rawInput);
  for (const key of ['command', 'CommandLine', 'cmd']) {
    if (typeof input?.[key] === 'string') return input[key];
  }
  return null;
}

function shellSegments(command: string): string[][] {
  const segments: string[][] = [];
  let words: string[] = [];
  let token = '';
  let inToken = false;
  let quote: "'" | '"' | null = null;

  const finishWord = (): void => {
    if (inToken) words.push(token);
    token = '';
    inToken = false;
  };

  const finishSegment = (): void => {
    finishWord();
    if (words.length > 0) segments.push(words);
    words = [];
  };

  for (let i = 0; i < command.length; i += 1) {
    const char = command[i]!;
    const next = command[i + 1];
    if (char === '\\' && quote !== "'" && next !== undefined &&
      (quote === null || ['"', '\\', '$', '`', '\n'].includes(next))) {
      if (next !== '\n') {
        token += next;
        inToken = true;
      }
      i += 1;
    } else if (quote) {
      if (char === quote) quote = null;
      else token += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      inToken = true;
    } else if (char === '#' && !inToken) {
      const newline = command.indexOf('\n', i);
      if (newline === -1) break;
      i = newline;
      finishSegment();
    } else if (char === '\n' || char === ';' || char === '|' ||
      (char === '&' && !/[<>]/.test(command[i - 1] ?? ''))) {
      finishSegment();
    } else if (/\s/.test(char)) {
      finishWord();
    } else {
      token += char;
      inToken = true;
    }
  }
  if (!quote) finishSegment();
  return segments;
}

function executableName(token: string | undefined): string | undefined {
  return token?.split('/').at(-1);
}

function parseCommands(command: string, wrapperDepth: number): StageCommand[] {
  const result: StageCommand[] = [];
  for (const words of shellSegments(command)) {
    let index = 0;
    while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index] ?? '')) index += 1;
    if (executableName(words[index]) === 'env') {
      index += 1;
      if (words[index] === '--') index += 1;
      while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index] ?? '')) index += 1;
    }
    const executable = executableName(words[index]);
    if (executable === 'impl') {
      const action = words[index + 1];
      const candidate = words[index + 2];
      const stageId = candidate && isValidStageId(candidate) ? candidate : null;
      if (action === 'run') result.push({ action });
      if (action === 'resume') result.push({ action, stageId });
      if (action === 'workspace') result.push({ action, stageId, operation: words[index + 3] ?? null });
    } else if (wrapperDepth < 8 && (executable === 'sh' || executable === 'bash' || executable === 'zsh')) {
      index += 1;
      while (/^-[il]+$/.test(words[index] ?? '')) index += 1;
      const inner = words[index + 1];
      if (inner && /^-[il]*c[il]*$/.test(words[index] ?? '')) {
        result.push(...parseCommands(inner, wrapperDepth + 1));
      }
    }
  }
  return result;
}

export function stageCommands(command: string | null): StageCommand[] {
  return command ? parseCommands(command, 0) : [];
}

export function refreshesStage(command: StageCommand): boolean {
  return command.action === 'workspace' &&
    (command.operation === 'publish' || command.operation === 'discard' || command.operation === 'recover');
}

function rawOutputTexts(raw: unknown): string[] {
  if (typeof raw === 'string') return [raw];
  if (Array.isArray(raw)) return raw.flatMap(rawOutputTexts);
  const record = asRecord(raw);
  if (!record) return [];
  if (record.type === 'text' && typeof record.text === 'string') return [record.text];
  if (record.type === 'content') return rawOutputTexts(record.content);
  return ['output', 'stdout', 'stderr', 'content'].flatMap((key) => rawOutputTexts(record[key]));
}

export function extractUpdateOutputText(update: Record<string, unknown>): string {
  const claude = asRecord(asRecord(update._meta)?.claudeCode);
  return [...new Set([
    ...rawOutputTexts(update.rawOutput),
    ...rawOutputTexts(update.stdout),
    ...rawOutputTexts(update.stderr),
    ...rawOutputTexts(claude?.toolResponse),
    ...rawOutputTexts(update.content),
  ])].join('\n');
}

export function extractStageIdsFromOutput(output: string): string[] {
  const ids = new Set<string>();
  for (const match of output.matchAll(/^stage_id:[ \t]*(\S+)[ \t]*\r?$/gm)) {
    const id = match[1]!;
    if (id === 'none' || isValidStageId(id)) ids.add(id);
  }
  return [...ids];
}

const MAX_TERMINAL_LINE = 4_096;
const STAGE_OUTPUT_LINE = /^(?:stage_id|status|reason|fallback):/;

interface StageTerminalStream {
  terminalId: string | null;
  // Null drops an oversized line until its next newline instead of parsing its suffix.
  partialLine: string | null;
}

function readTerminalStageLines(stream: StageTerminalStream, data: string): string {
  const lines: string[] = [];
  let start = 0;
  while (start < data.length) {
    const newline = data.indexOf('\n', start);
    const end = newline === -1 ? data.length : newline;
    if (stream.partialLine !== null) {
      if (stream.partialLine.length + end - start <= MAX_TERMINAL_LINE) {
        stream.partialLine += data.slice(start, end);
      } else {
        stream.partialLine = null;
      }
    }
    if (newline === -1) break;
    if (stream.partialLine !== null && STAGE_OUTPUT_LINE.test(stream.partialLine)) {
      lines.push(stream.partialLine.replace(/\r$/, ''));
    }
    stream.partialLine = '';
    start = newline + 1;
  }
  return lines.join('\n');
}

// Codex delivers shell output as terminal deltas rather than rawOutput. Keep only
// complete impl summary lines, and only while their recognized tool call is active.
export class StageTerminalOutputs {
  private readonly streams = new Map<string, StageTerminalStream>();

  clear(): void {
    this.streams.clear();
  }

  observe(toolCallId: string, update: Record<string, unknown>, stageCommand: boolean) {
    const meta = asRecord(update._meta);
    if (toolCallId && stageCommand && !this.streams.has(toolCallId)) {
      const announcedId = asRecord(meta?.terminal_info)?.terminal_id;
      this.streams.set(toolCallId, {
        terminalId: typeof announcedId === 'string' && announcedId ? announcedId : null,
        partialLine: '',
      });
    }
    const stream = this.streams.get(toolCallId);
    if (!stream) return null;

    let output = '';
    let exitCode: number | null = null;
    const delta = asRecord(meta?.terminal_output_delta);
    if (typeof delta?.terminal_id === 'string' && delta.terminal_id && typeof delta.data === 'string' &&
      (!stream.terminalId || stream.terminalId === delta.terminal_id)) {
      stream.terminalId = delta.terminal_id;
      output = readTerminalStageLines(stream, delta.data);
    }
    const exit = asRecord(meta?.terminal_exit);
    if (typeof exit?.terminal_id === 'string' && exit.terminal_id &&
      (!stream.terminalId || stream.terminalId === exit.terminal_id)) {
      if (typeof exit.exit_code === 'number' && Number.isInteger(exit.exit_code)) exitCode = exit.exit_code;
      this.streams.delete(toolCallId);
    } else if (update.status === 'completed' || update.status === 'failed') {
      this.streams.delete(toolCallId);
    }
    return { output, exitCode };
  }
}
