import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { StageView } from '../../shared/types.js';
import { workspaceSelection, type WorkspaceAction, type WorkspaceResult } from '../../shared/workspace.js';
import type { ImplRunner } from '../cli/implRunner.js';
import { parseStageStatus } from './stageReader.js';

const PATCH_LIMIT_BYTES = 1024 * 1024;
const RESOLUTION_TIMEOUT_MS = 60_000;

interface WorkspaceRequest {
  action: WorkspaceAction;
  round: number;
  guard: string;
}

interface OwnedStage {
  id: string;
  checkout: string;
  read: () => Promise<StageView | null>;
  refresh: () => void;
}

export function parseWorkspaceRequest(body: unknown): WorkspaceRequest | null {
  if (!body || typeof body !== 'object') return null;
  const { action, round, guard, confirmed } = body as Record<string, unknown>;
  if (
    (action !== 'show' && action !== 'publish' && action !== 'discard') ||
    (action !== 'show' && confirmed !== true) ||
    typeof round !== 'number' || !Number.isSafeInteger(round) || round < 1 ||
    typeof guard !== 'string' || guard.length === 0 || guard.length > 8192
  ) return null;
  return { action, round, guard };
}

async function recordedPatch(roundDir: string): Promise<WorkspaceResult['patch']> {
  const round = await fs.lstat(roundDir).catch(() => null);
  if (!round?.isDirectory()) return null;
  const handle = await fs.open(path.join(roundDir, 'changes.patch'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!handle) return null;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > PATCH_LIMIT_BYTES) return null;
    const [data, marker] = await Promise.all([
      handle.read({ buffer: Buffer.alloc(stat.size), position: 0 }),
      fs.lstat(path.join(roundDir, 'evidence-incomplete')).catch(() => null),
    ]);
    if (data.bytesRead !== stat.size) return null;
    return { raw: data.buffer.toString('utf8'), incomplete: marker !== null };
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

function matches(stage: StageView | null, request: WorkspaceRequest): boolean {
  const selection = stage && workspaceSelection(stage);
  return selection?.round === request.round && selection.guard === request.guard;
}

export function createWorkspaceActions(runImpl: ImplRunner, stateRoot: string) {
  const inFlight = new Set<string>();
  return async (
    stage: OwnedStage,
    request: WorkspaceRequest,
  ): Promise<{ status: number; body: WorkspaceResult }> => {
    const { action, round } = request;
    const finish = async (
      status: number,
      error: string | null,
      command: WorkspaceResult['command'] = null,
    ) => {
      const latest = await stage.read();
      if (action !== 'show') stage.refresh();
      if (status === 200 && action === 'show' && !matches(latest, request)) {
        return { status: 409, body: { stage: latest, error: 'This workspace changed during inspection.', command: null, patch: null } };
      }
      const patch = status === 200 && action === 'show'
        ? await recordedPatch(path.join(stateRoot, stage.id, `round-${round}`))
        : null;
      return { status, body: { stage: latest, error, command, patch } };
    };
    if (inFlight.has(stage.id)) {
      return finish(409, 'Another workspace action is in progress for this stage.');
    }
    inFlight.add(stage.id);
    try {
      const updatedMessage = 'This workspace changed. Review the current round before trying again.';
      const current = await stage.read();
      if (!current) return await finish(404, 'Stage not found');
      if (!matches(current, request)) return await finish(409, updatedMessage);

      if (action !== 'show') {
        if (workspaceSelection(current)?.needsRecovery) {
          return await finish(409, 'This stage has an unfinished publish. Run its recovery command first.');
        }
        const statusResult = await runImpl(['status', stage.id, '--repo', stage.checkout, '--json'], { timeoutMs: 5_000 });
        if (statusResult.code !== 0) {
          return await finish(422, statusResult.error ?? 'Could not check the current CLI workspace.', statusResult);
        }
        const status = parseStageStatus(statusResult.stdout, stage.id, round);
        if (!status || status.running || !status.workspaceKept || status.unfinishedPublish !== false) {
          return await finish(409, updatedMessage);
        }
        if (!matches(await stage.read(), request)) return await finish(409, updatedMessage);
      }

      // The CLI takes the repo lock and selects the latest round inside that lock.
      const result = await runImpl(['workspace', stage.id, action, '--repo', stage.checkout],
        { timeoutMs: action === 'show' ? undefined : RESOLUTION_TIMEOUT_MS });
      if (result.code === 0) return await finish(200, null, result);
      return await finish(422, result.error ?? `impl could not ${action} this workspace.`, result);
    } finally {
      inFlight.delete(stage.id);
    }
  };
}
