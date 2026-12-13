import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EvidenceCache, evidenceStat, fileRevision } from '../fileEvidence.js';
import type { SubagentRun } from '../../shared/types.js';

export type { SubagentRun };

export interface ReadSubagentRunsOptions {
  checkoutPath: string;
  acpSessionId: string | null;
  projectsRoot: string;
  stateRoot?: string;
  limitsLogPath?: string;
}

interface AgentLimitEntry {
  at: string | null;
  sessionId: string | null;
  toolUseId: string;
  requestedEffort: string | null;
  appliedEffort: string | null;
}

// Replace every non-alphanumeric character with a hyphen for Claude project slugs.
const NON_ALNUM_RE = /[^A-Za-z0-9]/g;

// Match Claude subagent metadata filenames and capture the agent id.
const SUBAGENT_META_RE = /^agent-(.+)\.meta\.json$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafeSessionSegment(value: string): boolean {
  return value.length > 0 && !value.includes('/') && !value.includes('\\') && !value.includes('..');
}

export function slugifyCwd(realPath: string): string {
  return realPath.replace(NON_ALNUM_RE, '-');
}

export async function cwdSlug(checkoutPath: string): Promise<string> {
  let resolved: string;
  try {
    resolved = await fs.realpath(checkoutPath);
  } catch {
    resolved = path.resolve(checkoutPath);
  }
  return slugifyCwd(resolved);
}

function normalizeLogField(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  if (!trimmed || trimmed === '-') {
    return null;
  }
  return trimmed;
}

async function parseAgentLimitsLog(logPath: string): Promise<Map<string, AgentLimitEntry>> {
  const entries = new Map<string, AgentLimitEntry>();
  let raw: string;
  try {
    raw = await fs.readFile(logPath, 'utf8');
  } catch {
    return entries;
  }

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    const cols = trimmed.split('\t');
    if (cols.length < 5) {
      continue;
    }
    const toolUseId = normalizeLogField(cols[2]);
    if (!toolUseId) {
      continue;
    }
    entries.set(toolUseId, {
      at: normalizeLogField(cols[0]),
      sessionId: normalizeLogField(cols[1]),
      toolUseId,
      requestedEffort: normalizeLogField(cols[3]),
      appliedEffort: normalizeLogField(cols[4]),
    });
  }

  return entries;
}

const limitEvidence = new EvidenceCache<Map<string, AgentLimitEntry>>(16);
const subagentEvidence = new EvidenceCache<Record<string, unknown> | null>(512);

export async function readAgentLimitsLog(logPath: string): Promise<Map<string, AgentLimitEntry>> {
  const stat = await evidenceStat(logPath);
  return stat?.isFile()
    ? limitEvidence.read(logPath, fileRevision(stat), () => parseAgentLimitsLog(logPath))
    : new Map();
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export async function readSubagentRuns(opts: ReadSubagentRunsOptions): Promise<SubagentRun[]> {
  if (!opts.acpSessionId || !isSafeSessionSegment(opts.acpSessionId)) {
    return [];
  }

  const stateRoot = opts.stateRoot ?? path.join(os.homedir(), '.local', 'state', 'ai-impl');
  const limitsLogPath = opts.limitsLogPath ?? path.join(stateRoot, 'agent-limits.log');

  const [slug, limitsMap] = await Promise.all([
    cwdSlug(opts.checkoutPath),
    readAgentLimitsLog(limitsLogPath),
  ]);

  const subagentsDir = path.join(opts.projectsRoot, slug, opts.acpSessionId, 'subagents');
  let dirEntries;
  try {
    dirEntries = await fs.readdir(subagentsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const runs: SubagentRun[] = [];
  for (const entry of dirEntries) {
    if (!entry.isFile()) {
      continue;
    }
    const match = SUBAGENT_META_RE.exec(entry.name);
    if (!match?.[1]) {
      continue;
    }
    const agentId = match[1];
    const filePath = path.join(subagentsDir, entry.name);

    const stat = await evidenceStat(filePath);
    if (!stat?.isFile()) continue;
    const parsed = await subagentEvidence.read(filePath, fileRevision(stat), async () => {
      try {
        const record: unknown = JSON.parse(await fs.readFile(filePath, 'utf8'));
        return isRecord(record) ? record : null;
      } catch {
        return null;
      }
    });
    if (!parsed) continue;

    const toolUseId = stringOrNull(parsed.toolUseId);
    const id = toolUseId ?? agentId;
    const type = stringOrNull(parsed.agentType) ?? 'subagent';
    const model = stringOrNull(parsed.model);
    const effort = stringOrNull(parsed.effort);
    const limitEntry = toolUseId ? limitsMap.get(toolUseId) : undefined;
    const requestedEffort = limitEntry?.requestedEffort ?? null;

    let startedAt =
      stringOrNull(parsed.startedAt) ??
      stringOrNull(parsed.createdAt) ??
      limitEntry?.at ??
      null;

    if (!startedAt) {
      const ms = stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs;
      if (Number.isFinite(ms) && ms > 0) startedAt = new Date(ms).toISOString();
    }

    runs.push({
      id,
      type,
      model,
      effort,
      requestedEffort,
      startedAt,
    });
  }

  runs.sort((a, b) => {
    if (a.startedAt && b.startedAt) {
      const cmp = Date.parse(a.startedAt) - Date.parse(b.startedAt);
      if (cmp !== 0) {
        return cmp;
      }
    } else if (a.startedAt) {
      return -1;
    } else if (b.startedAt) {
      return 1;
    }
    return a.id.localeCompare(b.id);
  });

  return runs;
}
