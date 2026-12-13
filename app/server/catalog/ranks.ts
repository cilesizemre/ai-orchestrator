import fs from 'node:fs/promises';
import path from 'node:path';
import { scoreFor } from '../../shared/catalog.js';

export { scoreFor };

// Non-negative integer rank score.
const INTEGER_PATTERN = /^[0-9]+$/;

export function parseRanks(content: string): Record<string, number> {
  const scores: Record<string, number> = {};
  for (const rawLine of content.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const parts = line.split('\t');
    const id = parts[0]?.trim() ?? '';
    const scoreText = parts[1]?.trim() ?? '';
    if (!id || !INTEGER_PATTERN.test(scoreText)) {
      continue;
    }
    if (!Object.hasOwn(scores, id)) {
      scores[id] = Number(scoreText);
    }
  }
  return scores;
}

export async function loadRanks(aiHome: string): Promise<Record<string, number>> {
  const ranksPath = path.join(aiHome, 'config', 'model-ranks.tsv');
  try {
    const content = await fs.readFile(ranksPath, 'utf8');
    return parseRanks(content);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    throw err;
  }
}
