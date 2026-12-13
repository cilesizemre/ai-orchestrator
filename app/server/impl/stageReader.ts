import fs from 'node:fs/promises';
import path from 'node:path';
import type { StageView, Team } from '../../shared/types.js';
import { createImplRunner, type ImplRunner } from '../cli/implRunner.js';
import { EvidenceCache, evidenceStat, fileRevision } from '../fileEvidence.js';
import { isValidStageId } from './stageCommands.js';
import { parseStage, ROUND_DIR_RE, type StageStatusProbeRequest, type StageStatusProbeResult } from './stageParser.js';

const STATUS_IDLE_MS = 10_000;
const STATUS_TIMEOUT_MS = 5_000;
const STAGE_FILES = ['summary.json', 'repo', 'task', 'prompt.md', 'changes.patch', 'picks', 'allow', 'checkout'];
const ROUND_FILES = [
  'summary.json', 'backend', 'model', 'effort', 'started_at', 'round.start', 'changes.patch',
  'reverted.patch', 'resolved', 'prompt.md', 'journal', 'subscription.json',
];

interface StageEvidence {
  view: StageView;
  expiresAt: number;
}

interface StageReaderOptions {
  stateRoot: string;
  aiHome: string | null;
  getPath?: () => Promise<string>;
  getBaseEnv?: () => NodeJS.ProcessEnv;
  runImpl?: ImplRunner;
  now?: () => number;
}

interface StatusProbe {
  requestedAt: number;
  lastRound: number;
  lastChangedAt: number;
  result: Promise<StageStatusProbeResult | null>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function parseStageStatus(stdout: string, stageId: string, lastRound: number):
  (StageStatusProbeResult & { unfinishedPublish?: boolean }) | null {
  let envelope: Record<string, unknown> | null;
  try {
    envelope = asRecord(JSON.parse(stdout) as unknown);
  } catch {
    return null;
  }
  if (envelope?.schema !== 1 || !Array.isArray(envelope.stages)) return null;
  const records = envelope.stages.map(asRecord).filter((stage) => stage?.stage_id === stageId);
  const stage = records.length === 1 ? records[0] : null;
  if (!stage || typeof stage.running !== 'boolean' || asRecord(stage.last_round)?.round !== lastRound) return null;
  return {
    running: stage.running,
    workspaceKept: typeof stage.workspace_kept === 'boolean' ? stage.workspace_kept : undefined,
    workspaceState: typeof stage.workspace_state === 'string' ? stage.workspace_state : undefined,
    nextAction: typeof stage.next_action === 'string' ? stage.next_action : undefined,
    unfinishedPublish: typeof stage.unfinished_publish === 'boolean' ? stage.unfinished_publish : undefined,
  };
}

export class StageReader {
  readonly stateRoot: string;
  private readonly evidence = new EvidenceCache<StageEvidence>(128);
  private readonly repos = new EvidenceCache<string | null>(128);
  private readonly probes = new Map<string, StatusProbe>();
  private readonly runImpl: ImplRunner;

  constructor(private readonly options: StageReaderOptions) {
    this.stateRoot = path.resolve(options.stateRoot);
    this.runImpl = options.runImpl ?? createImplRunner(options);
  }

  async read(stageId: string, team: Team | null = null): Promise<StageView | null> {
    if (!isValidStageId(stageId)) return null;
    const dir = path.join(this.stateRoot, stageId);
    const stat = await fs.lstat(dir).catch(() => null);
    if (!stat?.isDirectory()) return null;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    const roundDirs = entries.filter((entry) => entry.isDirectory() && ROUND_DIR_RE.test(entry.name))
      .map((entry) => entry.name).sort();
    const paths = STAGE_FILES.map((file) => path.join(dir, file));
    for (const round of roundDirs) {
      const roundDir = path.join(dir, round);
      paths.push(roundDir, ...ROUND_FILES.map((file) => path.join(roundDir, file)));
    }
    const revisions = await Promise.all(paths.map(async (file) => fileRevision(await evidenceStat(file))));
    const evidenceRevision = JSON.stringify([fileRevision(stat), roundDirs, revisions]);
    const key = JSON.stringify([stageId, team?.implementers ?? null]);
    const clock = this.options.now ?? Date.now;
    const load = async (): Promise<StageEvidence> => {
      let expiresAt = Infinity;
      const view = await parseStage(dir, {
        team,
        directoryId: stageId,
        probeStatus: (request) => {
          if (this.options.aiHome && request.lastRound !== null) {
            const result = this.probe(request);
            expiresAt = Math.max(request.lastChangedAt + STATUS_IDLE_MS,
              (this.probes.get(stageId)?.requestedAt ?? 0) + STATUS_IDLE_MS);
            return result;
          }
          return this.probe(request);
        },
      });
      return { view, expiresAt };
    };
    const value = await this.evidence.read(key, evidenceRevision, load);
    if (clock() < value.expiresAt) return value.view;
    return (await this.evidence.refresh(key, evidenceRevision, value, load)).view;
  }

  async readRepo(stageId: string): Promise<string | null> {
    if (!isValidStageId(stageId)) return null;
    const dir = path.join(this.stateRoot, stageId);
    const stat = await fs.lstat(dir).catch(() => null);
    if (!stat?.isDirectory()) return null;
    const file = path.join(dir, 'repo');
    const repoStat = await evidenceStat(file);
    if (!repoStat?.isFile()) return null;
    return this.repos.read(stageId, fileRevision(repoStat), async () => {
      const repo = (await fs.readFile(file, 'utf8')).trim();
      return path.isAbsolute(repo) ? repo : null;
    }).catch(() => null);
  }

  private async probe(request: StageStatusProbeRequest): Promise<StageStatusProbeResult | null> {
    const { stageId, lastChangedAt, lastRound } = request;
    const clock = this.options.now ?? Date.now;
    if (!this.options.aiHome || lastRound === null || clock() - lastChangedAt < STATUS_IDLE_MS) return null;
    const now = clock();
    const previous = this.probes.get(stageId);
    if (previous && now - previous.requestedAt < STATUS_IDLE_MS) {
      return previous.lastRound === lastRound && previous.lastChangedAt === lastChangedAt ? previous.result : null;
    }

    const result = this.readStatus(stageId, lastRound);
    this.probes.delete(stageId);
    this.probes.set(stageId, { requestedAt: now, lastChangedAt, lastRound, result });
    if (this.probes.size > 128) {
      const oldest = this.probes.keys().next().value;
      if (oldest !== undefined) this.probes.delete(oldest);
    }
    return result;
  }

  private async readStatus(stageId: string, lastRound: number): Promise<StageStatusProbeResult | null> {
    const result = await this.runImpl(['status', stageId, '--json'], { timeoutMs: STATUS_TIMEOUT_MS });
    return result.code === 0 ? parseStageStatus(result.stdout, stageId, lastRound) : null;
  }
}
