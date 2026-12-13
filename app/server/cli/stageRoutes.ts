import { createHmac, randomBytes } from 'node:crypto';
import type { Express } from 'express';
import { isPruneDays, type PrunePreview } from '../../shared/repoStages.js';
import { isValidStageId } from '../impl/stageCommands.js';
import { isAllowedOrigin, tokensMatch } from '../security.js';
import { cliFailure, findCliRepo, type CliRoutesContext } from './context.js';

const PRUNE_TIMEOUT_MS = 120_000;
const PRUNE_WOULD_REMOVE = /^would remove: (\S+) \(([^()]+)\)$/;
const PRUNE_WOULD_FREE = /^would free: (\S+) \((\d+) bytes\)$/;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function optionalText(value: unknown): boolean {
  return value === null || typeof value === 'string';
}

function validStageId(value: unknown): value is string {
  return typeof value === 'string' && value === value.trim() && isValidStageId(value);
}

function validStage(value: unknown, repo: string, withSize: boolean): boolean {
  const stage = record(value);
  return !!stage && validStageId(stage.stage_id) && stage.repo === repo &&
    (!withSize || nonNegativeInteger(stage.size_kb)) && optionalText(stage.final_status) && optionalText(stage.reason) &&
    optionalText(stage.updated_at) && optionalText(stage.workspace_state) && typeof stage.next_action === 'string' &&
    typeof stage.running === 'boolean' && typeof stage.workspace_kept === 'boolean' &&
    typeof stage.unfinished_publish === 'boolean';
}

function validLock(value: unknown): boolean {
  const lock = record(value);
  if (!lock || ![true, false, null].includes(lock.held as boolean | null) ||
    ![true, false, null].includes(lock.stale as boolean | null)) return false;
  if (lock.owner === null) return true;
  const owner = record(lock.owner);
  return !!owner && nonNegativeInteger(owner.pid) && optionalText(owner.stage) && optionalText(owner.host) && optionalText(owner.command);
}

function readStagesOutput(stdout: string, repo: string, action: 'stages' | 'status', id: string | null) {
  let data: Record<string, unknown> | null;
  try {
    data = record(JSON.parse(stdout));
  } catch {
    return null;
  }
  if (!data || data.schema !== 1 || data.repo !== repo || !Array.isArray(data.stages) ||
    !data.stages.every((stage) => validStage(stage, repo, action === 'stages'))) return null;
  if (action === 'stages') {
    if (data.count !== data.stages.length || !nonNegativeInteger(data.total_kb)) return null;
  } else if (!validLock(data.lock) || (id !== null && (data.stages.length !== 1 || data.stages[0].stage_id !== id))) {
    return null;
  }
  return data;
}

function readPrunePreview(stdout: string, repo: string): Omit<PrunePreview, 'token'> | null {
  const header = `repo: ${repo}\n`;
  if (!stdout.startsWith(header)) return null;
  const candidates: PrunePreview['candidates'] = [];
  const ids = new Set<string>();
  let total: PrunePreview['total'] | undefined;
  let bytes: PrunePreview['bytes'] | undefined;
  for (const line of stdout.slice(header.length).split(/\r?\n/)) {
    if (line.startsWith('would remove:')) {
      const match = PRUNE_WOULD_REMOVE.exec(line);
      if (!match || !validStageId(match[1]) || ids.has(match[1])) return null;
      ids.add(match[1]);
      candidates.push({ stage_id: match[1], size: match[2]! });
    } else if (line.startsWith('would free:')) {
      const match = PRUNE_WOULD_FREE.exec(line);
      if (!match || total !== undefined || !nonNegativeInteger(Number(match[2]))) return null;
      total = match[1];
      bytes = Number(match[2]);
    }
  }
  return total !== undefined && bytes !== undefined ? { candidates, total, bytes } : null;
}

export function registerStageRoutes(app: Express, context: CliRoutesContext): void {
  for (const action of ['stages', 'status'] as const) {
    app.get(`/api/cli/${action}`, async (req, res) => {
      const repo = await findCliRepo(context, req.query.repo);
      if (!repo) {
        res.status(404).json({ error: 'Repository not found.' });
        return;
      }
      const rawId = req.query.stageId;
      if (rawId !== undefined && (action !== 'status' || !validStageId(rawId))) {
        res.status(400).json({ error: 'Invalid stage ID.' });
        return;
      }
      const id = typeof rawId === 'string' ? rawId : null;
      const result = await context.runImpl([action, ...(id === null ? [] : [id]), '--repo', repo.path, '--json']);
      if (result.code !== 0) {
        res.status(502).json(cliFailure(result));
        return;
      }
      const data = readStagesOutput(result.stdout, repo.path, action, id);
      if (!data) {
        res.status(502).json({ error: `impl ${action} returned invalid JSON.` });
        return;
      }
      res.json(data);
    });
  }

  const secret = randomBytes(32);
  const inFlight = new Set<string>();

  app.post('/api/cli/prune', async (req, res) => {
    if (!isAllowedOrigin(req.get('origin'), context.getPort())) {
      res.status(403).json({ error: 'Forbidden origin.' });
      return;
    }
    const body = record(req.body);
    const { days, confirmed, token } = body ?? {};
    if (!isPruneDays(days)) {
      res.status(400).json({ error: 'Days must be a whole number from 1 to 3650.' });
      return;
    }
    if ((confirmed !== undefined && confirmed !== true) ||
      (confirmed === true && (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)))) {
      res.status(400).json({ error: 'Confirm the dry run before pruning.' });
      return;
    }
    const repo = await findCliRepo(context, body?.repo);
    if (!repo) {
      res.status(404).json({ error: 'Repository not found.' });
      return;
    }
    if (inFlight.has(repo.path)) {
      res.status(409).json({ error: 'Prune is already running for this repository.' });
      return;
    }
    if (confirmed) inFlight.add(repo.path);
    try {
      const args = ['prune', '--older-than', `${days}d`, '--repo', repo.path];
      const options = { timeoutMs: PRUNE_TIMEOUT_MS };
      const dryRun = await context.runImpl([...args, '--dry-run'], options);
      if (dryRun.code !== 0) {
        res.status(502).json(cliFailure(dryRun));
        return;
      }
      const preview = readPrunePreview(dryRun.stdout, repo.path);
      if (!preview) {
        res.status(502).json({ error: 'impl prune returned an invalid preview.' });
        return;
      }
      const candidates = preview.candidates.map(({ stage_id, size }) => [stage_id, size]).sort();
      const expected = createHmac('sha256', secret)
        .update(JSON.stringify([repo.path, days, candidates, preview.bytes])).digest('hex');
      const plan: PrunePreview = { ...preview, token: expected };
      if (!confirmed) {
        res.json(plan);
        return;
      }
      if (!tokensMatch(expected, typeof token === 'string' ? token : undefined) || plan.candidates.length === 0) {
        res.status(409).json({ error: 'The prune plan changed. Review the current preview.', preview: plan });
        return;
      }
      const result = await context.runImpl(args, options);
      const output = { stdout: result.stdout, stderr: result.stderr };
      if (result.code !== 0) {
        res.status(502).json({ ...cliFailure(result), ...output });
        return;
      }
      res.json(output);
    } finally {
      if (confirmed) inFlight.delete(repo.path);
    }
  });
}
