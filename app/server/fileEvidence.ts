import type { Stats } from 'node:fs';
import fs from 'node:fs/promises';

export function fileRevision(stat: Stats | null): string {
  return stat ? [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':') : '';
}

export async function evidenceStat(filePath: string): Promise<Stats | null> {
  return fs.stat(filePath).catch(() => null);
}

export class EvidenceCache<T> {
  private readonly entries = new Map<string, { revision: string; result: Promise<T> }>();

  constructor(private readonly capacity: number) {}

  async refresh(key: string, revision: string, value: T, load: () => Promise<T>): Promise<T> {
    const previous = this.entries.get(key);
    if (previous?.revision === revision && await previous.result === value && this.entries.get(key) === previous) {
      this.entries.delete(key);
    }
    return this.read(key, revision, load);
  }

  read(key: string, revision: string, load: () => Promise<T>): Promise<T> {
    const previous = this.entries.get(key);
    this.entries.delete(key);
    if (previous?.revision === revision) {
      this.entries.set(key, previous);
      return previous.result;
    }

    const entry = { revision, result: Promise.resolve().then(load) };
    this.entries.set(key, entry);
    if (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    void entry.result.catch(() => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    });
    return entry.result;
  }
}
