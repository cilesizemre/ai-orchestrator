import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { EventPage, LoggedEvent } from '../../shared/types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseLoggedEvent(line: string): LoggedEvent | null {
  try {
    const parsed: unknown = JSON.parse(line);
    if (!isRecord(parsed)) {
      return null;
    }
    if (
      typeof parsed.seq !== 'number' ||
      !Number.isInteger(parsed.seq) ||
      typeof parsed.at !== 'string' ||
      (parsed.dir !== 'in' && parsed.dir !== 'out' && parsed.dir !== 'app') ||
      typeof parsed.kind !== 'string'
    ) {
      return null;
    }
    return {
      seq: parsed.seq,
      at: parsed.at,
      dir: parsed.dir,
      kind: parsed.kind,
      payload: parsed.payload,
    };
  } catch {
    return null;
  }
}

function scanLastSeq(filePath: string): number {
  let content: string;
  try {
    content = fsSync.readFileSync(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return 0;
    }
    throw err;
  }

  let maxSeq = 0;
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    const event = parseLoggedEvent(trimmed);
    if (event && event.seq > maxSeq) {
      maxSeq = event.seq;
    }
  }
  return maxSeq;
}


const INDEX_STRIDE = 256;
const WRITE_BATCH_SIZE = 256;
const WRITE_DELAY_MS = 15;

interface LogPosition {
  seq: number;
  offset: number;
  count: number;
}

interface PendingEvent {
  event: LoggedEvent;
  line: string;
}

export interface EventWindow {
  after?: number;
  before?: number;
  limit: number;
}

async function* readLines(filePath: string, start: number, end: number):
  AsyncIterable<{ line: Buffer; offset: number }> {
  if (end <= start) return;
  const stream = fsSync.createReadStream(filePath, { start, end: end - 1 });
  let remainder: Buffer = Buffer.alloc(0);
  let offset = start;
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      const data = remainder.length ? Buffer.concat([remainder, chunk]) : chunk;
      let index = 0;
      for (let newline = data.indexOf(10); newline >= 0; newline = data.indexOf(10, index)) {
        yield { line: data.subarray(index, newline), offset };
        offset += newline - index + 1;
        index = newline + 1;
      }
      remainder = data.subarray(index);
    }
    if (remainder.length) yield { line: remainder, offset };
  } finally {
    stream.destroy();
  }
}

export class EventLog {
  private lastSeq = 0;
  private firstSeq = 0;
  private dirReady = false;
  private indexed = false;
  private ordered = true;
  private count = 0;
  private fileSize = 0;
  private needsNewline = false;
  private readonly index: LogPosition[] = [];
  private queue: PendingEvent[] = [];
  private inFlight: PendingEvent[] = [];
  private writing: Promise<void> | null = null;
  private observe?: (event: LoggedEvent) => void;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private failure: Error | null = null;

  constructor(private readonly filePath: string, private readonly onWriteError?: (error: Error) => void) {
    if (!onWriteError) this.lastSeq = scanLastSeq(filePath);
  }

  static async open(
    filePath: string,
    onWriteError: (error: Error) => void,
    observe?: (event: LoggedEvent) => void,
  ): Promise<EventLog> {
    const log = new EventLog(filePath, onWriteError);
    const stat = await fs.stat(filePath).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
      return null;
    });
    log.fileSize = stat?.size ?? 0;
    for await (const { line, offset } of readLines(filePath, 0, log.fileSize)) {
      const event = parseLoggedEvent(line.toString());
      if (event) {
        log.recordPosition(event.seq, offset);
        log.lastSeq = Math.max(log.lastSeq, event.seq);
        observe?.(event);
      }
      log.needsNewline = offset + line.length === log.fileSize;
    }
    log.indexed = true;
    log.observe = observe;
    return log;
  }

  append(e: Omit<LoggedEvent, 'seq' | 'at'>): LoggedEvent {
    if (this.failure && this.queue.length >= WRITE_BATCH_SIZE) throw this.failure;
    const event: LoggedEvent = { ...e, seq: this.lastSeq + 1, at: new Date().toISOString() };
    const line = JSON.stringify(event) + '\n';
    if (this.indexed) {
      if (!this.count && !this.queue.length && !this.inFlight.length) this.firstSeq = event.seq;
      this.queue.push({ event, line });
      if (this.queue.length >= WRITE_BATCH_SIZE) {
        this.startWrite();
      } else if (!this.timer && !this.writing && !this.failure) {
        this.timer = setTimeout(() => this.startWrite(), WRITE_DELAY_MS);
      }
    } else {
      if (!this.dirReady) {
        fsSync.mkdirSync(path.dirname(this.filePath), { recursive: true });
        this.dirReady = true;
      }
      fsSync.appendFileSync(this.filePath, line, 'utf8');
    }
    this.lastSeq = event.seq;
    this.observe?.(event);
    return event;
  }

  get canEvict(): boolean {
    return !this.writing && !this.queue.length && !this.failure;
  }

  get writeError(): Error | null {
    return this.failure;
  }

  get latestSeq(): number {
    return this.lastSeq;
  }

  async flush(): Promise<void> {
    while (this.writing || (this.queue.length && !this.failure)) {
      this.startWrite();
      await this.writing;
    }
    if (this.failure) throw this.failure;
  }

  async *read(after?: number): AsyncIterable<LoggedEvent> {
    yield* this.readRange(after);
  }

  async page(window: EventWindow): Promise<Omit<EventPage, 'epoch'>> {
    const { after, before, limit } = window;
    const latestSeq = this.lastSeq;
    const tailStart = after === undefined && this.ordered ? this.tailOffset(before, limit) : undefined;
    const items: LoggedEvent[] = [];
    for await (const event of this.readRange(after, before, tailStart)) {
      items.push(event);
      if (this.ordered && after !== undefined && items.length === limit) break;
    }
    if (!this.ordered) items.sort((a, b) => a.seq - b.seq);
    const events = after === undefined ? items.slice(-limit) : items.slice(0, limit);
    const first = events[0];
    const last = events.at(-1);
    return {
      events,
      latestSeq,
      hasOlder: first !== undefined && first.seq > this.firstSeq,
      hasNewer: last !== undefined && last.seq < latestSeq,
    };
  }

  private recordPosition(seq: number, offset: number): void {
    this.firstSeq = this.count === 0 ? seq : Math.min(this.firstSeq, seq);
    if (this.count && seq <= this.lastSeq && !this.indexed) this.ordered = false;
    if (this.count % INDEX_STRIDE === 0) this.index.push({ seq, offset, count: this.count });
    this.count += 1;
  }

  private indexBefore(seq: number): number {
    let start = 0;
    let end = this.index.length;
    while (start < end) {
      const middle = Math.floor((start + end) / 2);
      if (this.index[middle]!.seq < seq) start = middle + 1;
      else end = middle;
    }
    return start - 1;
  }

  private tailOffset(before: number | undefined, limit: number): number {
    const end = before === undefined ? this.count : (this.index[this.indexBefore(before)]?.count ?? 0);
    const start = Math.max(0, end - limit);
    return this.index[Math.floor(start / INDEX_STRIDE)]?.offset ?? 0;
  }

  private async *readRange(after?: number, before?: number, offset?: number): AsyncIterable<LoggedEvent> {
    const pending = [...this.inFlight, ...this.queue];
    const end = this.indexed ? this.fileSize : await fs.stat(this.filePath).then(
      (stat) => stat.size,
      (err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return 0;
        throw err;
      },
    );
    const start = offset ?? (this.ordered && after !== undefined
      ? (this.index[this.indexBefore(after + 1)]?.offset ?? 0)
      : 0);
    for await (const { line } of readLines(this.filePath, start, end)) {
      const event = parseLoggedEvent(line.toString());
      if (event && (after === undefined || event.seq > after)) {
        if (before !== undefined && event.seq >= before) {
          if (this.ordered) return;
          continue;
        }
        yield event;
      }
    }
    for (const { event } of pending) {
      if ((after === undefined || event.seq > after) && (before === undefined || event.seq < before)) yield event;
    }
  }

  private startWrite(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.writing || this.failure || !this.queue.length) return;
    this.inFlight = this.queue.splice(0, WRITE_BATCH_SIZE);
    this.writing = this.writeBatch(this.inFlight).catch((err: unknown) => {
      this.failure = new Error('Could not write the session event log', { cause: err });
      this.onWriteError?.(this.failure);
    }).finally(() => {
      this.writing = null;
      this.startWrite();
    });
  }

  private async writeBatch(batch: PendingEvent[]): Promise<void> {
    if (!this.dirReady) {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      this.dirReady = true;
    }
    const separator = this.needsNewline ? '\n' : '';
    const data = separator + batch.map(({ line }) => line).join('');
    await fs.appendFile(this.filePath, data, 'utf8');
    let offset = this.fileSize + separator.length;
    for (const { event, line } of batch) {
      this.recordPosition(event.seq, offset);
      offset += Buffer.byteLength(line);
    }
    this.fileSize = offset;
    this.inFlight = [];
    this.needsNewline = false;
  }
}
