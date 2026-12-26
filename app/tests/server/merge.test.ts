import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { mergeWorktree, previewWorktreeMerge, removeWorktree, resolveCheckout } from '../../server/git/checkouts.js';
import { startServer } from '../../server/index.js';
import type { ClientCommand, ServerEvent, WorktreeMergePreview } from '../../shared/protocol.js';
import type { Checkout, LoggedEvent, Team } from '../../shared/types.js';

const execFileAsync = promisify(execFile);
const aiHome = path.resolve(import.meta.dirname, '../../..');
const scenariosDir = path.resolve(import.meta.dirname, '../fake-agent/scenarios');

type WorktreeCheckout = Extract<Checkout, { kind: 'worktree' }>;

const AGY_TEAM: Team = {
  coordinator: { backend: 'agy', model: 'neon', effort: 'high', mode: 'auto' },
  implementers: [{ backend: 'opencode', maxEffort: 'high' }],
};

async function runGit(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, shell: false });
  return stdout;
}

async function initGitRepo(dir: string, branch = 'main'): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await runGit(['init', '-b', branch], dir);
  await runGit(['config', 'user.name', 'test'], dir);
  await runGit(['config', 'user.email', 'test@example.com'], dir);
  await fs.writeFile(path.join(dir, 'README.md'), 'hello\n', 'utf8');
  await runGit(['add', 'README.md'], dir);
  await runGit(['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'], dir);
}

async function commitFile(dir: string, relPath: string, content: string, message: string): Promise<string> {
  const fullPath = path.join(dir, relPath);
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.writeFile(fullPath, content, 'utf8');
  await runGit(['add', relPath], dir);
  await runGit(['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', message], dir);
  return (await runGit(['rev-parse', 'HEAD'], dir)).trim();
}

async function createWorktree(repoDir: string, rootDir: string, slug: string): Promise<WorktreeCheckout> {
  const checkout = await resolveCheckout({
    repo: repoDir,
    choice: { kind: 'worktree', slug },
    roots: [rootDir],
    liveSessions: [],
  });
  if (checkout.kind !== 'worktree') {
    throw new Error('Expected worktree checkout');
  }
  return checkout;
}

async function branchExists(repoDir: string, branch: string): Promise<boolean> {
  try {
    await runGit(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repoDir);
    return true;
  } catch {
    return false;
  }
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

function connectWs(port: number, token: string): Promise<{
  ws: WebSocket;
  received: ServerEvent[];
  waitForEvent: <T extends ServerEvent['type']>(
    predicate: (event: ServerEvent) => event is Extract<ServerEvent, { type: T }>,
  ) => Promise<Extract<ServerEvent, { type: T }>>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const received: ServerEvent[] = [];
    ws.on('message', (raw) => {
      received.push(JSON.parse(raw.toString('utf8')) as ServerEvent);
    });
    const waitForEvent = <T extends ServerEvent['type']>(
      predicate: (event: ServerEvent) => event is Extract<ServerEvent, { type: T }>,
    ): Promise<Extract<ServerEvent, { type: T }>> => {
      const existing = received.find(predicate);
      if (existing) {
        return Promise.resolve(existing);
      }
      return new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error('Timed out waiting for WS event')), 5_000);
        const onMsg = (raw: WebSocket.RawData) => {
          const parsed = JSON.parse(raw.toString('utf8')) as ServerEvent;
          if (predicate(parsed)) {
            clearTimeout(timer);
            ws.off('message', onMsg);
            res(parsed);
          }
        };
        ws.on('message', onMsg);
      });
    };
    ws.once('open', () => resolve({ ws, received, waitForEvent }));
    ws.once('error', reject);
  });
}

async function fetchMergePreview(server: Awaited<ReturnType<typeof startServer>>, sessionId: string): Promise<WorktreeMergePreview> {
  const response = await fetch(`http://127.0.0.1:${server.port}/api/sessions/${sessionId}/merge-preview`, {
    headers: { Authorization: `Bearer ${server.token}` },
    method: 'POST',
  });
  expect(response.status).toBe(200);
  return await response.json() as WorktreeMergePreview;
}

function getPreviewId(result: WorktreeMergePreview): string {
  if (!result.ok || !('previewId' in result)) throw new Error('Expected a confirmable merge preview');
  return result.previewId;
}

describe('mergeWorktree and removeWorktree', () => {
  let tempDir: string;
  let rootDir: string;
  let repoDir: string;

  beforeEach(async () => {
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-merge-')));
    rootDir = path.join(tempDir, 'workspace');
    repoDir = path.join(rootDir, 'demo-repo');
    await fs.mkdir(rootDir, { recursive: true });
    await initGitRepo(repoDir, 'main');
  });

  afterEach(async () => {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('clean merge returns the merge commit and preserves --no-ff history', async () => {
    const wt = await createWorktree(repoDir, rootDir, 'feature-a');
    await commitFile(wt.path, 'feature.txt', 'from worktree\n', 'add feature');

    const result = await mergeWorktree(wt);
    const head = (await runGit(['rev-parse', 'HEAD'], repoDir)).trim();
    expect(result).toEqual({ ok: true, commit: head });

    const parents = (await runGit(['rev-list', '--parents', '-n', '1', 'HEAD'], repoDir)).trim().split(' ');
    expect(parents).toHaveLength(3);

    const mergedContent = await fs.readFile(path.join(repoDir, 'feature.txt'), 'utf8');
    expect(mergedContent).toBe('from worktree\n');
  });

  it('returns nothingToMerge when the target already contains the worktree commits', async () => {
    const wt = await createWorktree(repoDir, rootDir, 'no-work');
    const base = await commitFile(repoDir, 'base.txt', 'main only\n', 'advance main');
    expect(await mergeWorktree(wt)).toEqual({ ok: true, nothingToMerge: true });
    expect((await runGit(['rev-parse', 'HEAD'], repoDir)).trim()).toBe(base);
  });

  it('previews the worktree changes without including target-only files or modifying either checkout', async () => {
    const wt = await createWorktree(repoDir, rootDir, 'review-feature');
    const base = await commitFile(repoDir, 'base.txt', 'main only\n', 'advance main');
    await commitFile(wt.path, 'another\nfile.txt', 'new file\n', 'add a second path');
    let branch = '';
    for (let index = 1; index <= 11; index += 1) {
      branch = await commitFile(wt.path, 'feature.txt', `version ${index}\n`, `update feature ${index}`);
    }

    const preview = await previewWorktreeMerge(wt);
    expect(preview).toMatchObject({
      ok: true,
      refs: { baseCommit: base, branchCommit: branch },
      summary: { base: 'main', branch: wt.branch, commitCount: 12, changedFileCount: 2 },
    });
    if (!preview.ok) throw new Error('Expected a valid merge preview');
    expect(preview.summary.commits).toHaveLength(10);
    expect(preview.summary.commits[0]).toEqual({ hash: expect.any(String), subject: 'update feature 11' });
    expect((await runGit(['rev-parse', 'HEAD'], repoDir)).trim()).toBe(base);
    expect((await runGit(['rev-parse', 'HEAD'], wt.path)).trim()).toBe(branch);
    expect(await pathExists(path.join(repoDir, 'feature.txt'))).toBe(false);
  });

  it('refuses merge when the worktree has uncommitted changes', async () => {
    const wt = await createWorktree(repoDir, rootDir, 'dirty-wt');
    await fs.writeFile(path.join(wt.path, 'wip.txt'), 'uncommitted\n', 'utf8');

    const headBefore = (await runGit(['rev-parse', 'HEAD'], repoDir)).trim();
    const result = await mergeWorktree(wt);

    expect(result).toEqual({
      ok: false,
      reason: 'dirty-worktree',
      files: ['wip.txt'],
    });
    expect((await runGit(['rev-parse', 'HEAD'], repoDir)).trim()).toBe(headBefore);
  });

  it('refuses merge when the main checkout has uncommitted changes', async () => {
    const wt = await createWorktree(repoDir, rootDir, 'dirty-base');
    await commitFile(wt.path, 'clean.txt', 'ok\n', 'add clean');
    await fs.writeFile(path.join(repoDir, 'README.md'), 'local edit\n', 'utf8');

    const headBefore = (await runGit(['rev-parse', 'HEAD'], repoDir)).trim();
    const result = await mergeWorktree(wt);

    expect(result).toEqual({
      ok: false,
      reason: 'dirty-base',
      files: ['README.md'],
    });
    expect((await runGit(['rev-parse', 'HEAD'], repoDir)).trim()).toBe(headBefore);
  });

  it('refuses merge when the main checkout is on another branch', async () => {
    const wt = await createWorktree(repoDir, rootDir, 'wrong-base');
    await commitFile(wt.path, 'work.txt', 'ok\n', 'add work');
    await runGit(['checkout', '-b', 'other-branch'], repoDir);

    const headBefore = (await runGit(['rev-parse', 'HEAD'], repoDir)).trim();
    const result = await mergeWorktree(wt);

    expect(result).toEqual({
      ok: false,
      reason: 'wrong-branch',
      files: [],
    });
    expect((await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoDir)).trim()).toBe('other-branch');
    expect((await runGit(['rev-parse', 'HEAD'], repoDir)).trim()).toBe(headBefore);
  });

  it('aborts on conflict, lists conflicting files, and leaves main checkout unchanged', async () => {
    const wt = await createWorktree(repoDir, rootDir, 'conflict-wt');
    await commitFile(wt.path, 'README.md', 'worktree version\n', 'edit in worktree');
    await commitFile(repoDir, 'README.md', 'main version\n', 'edit in main');

    const headBefore = (await runGit(['rev-parse', 'HEAD'], repoDir)).trim();
    const result = await mergeWorktree(wt);

    expect(result).toEqual({
      ok: false,
      reason: 'conflict',
      files: ['README.md'],
    });

    expect((await runGit(['rev-parse', 'HEAD'], repoDir)).trim()).toBe(headBefore);
    expect((await runGit(['status', '--porcelain'], repoDir)).trim()).toBe('');
    expect(await fs.readFile(path.join(repoDir, 'README.md'), 'utf8')).toBe('main version\n');
    await expect(runGit(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], repoDir)).rejects.toThrow();
  });

  it('removeWorktree deletes the worktree dir and branch after merge', async () => {
    const wt = await createWorktree(repoDir, rootDir, 'to-remove');
    await commitFile(wt.path, 'done.txt', 'done\n', 'finish work');
    const merged = await mergeWorktree(wt);
    expect(merged.ok).toBe(true);

    await removeWorktree(wt);

    expect(await pathExists(wt.path)).toBe(false);
    expect(await branchExists(repoDir, wt.branch)).toBe(false);
  });

  it('removeWorktree does not delete an unmerged branch and returns an error', async () => {
    const wt = await createWorktree(repoDir, rootDir, 'unmerged-wt');
    await commitFile(wt.path, 'unmerged.txt', 'keep me\n', 'unmerged commit');

    await expect(removeWorktree(wt)).rejects.toThrow(/not fully merged|branch -d/i);
    expect(await branchExists(repoDir, wt.branch)).toBe(true);
    expect(await pathExists(wt.path)).toBe(true);
  });

  it('removeWorktree removes a merged worktree when the main checkout is on another branch', async () => {
    const wt = await createWorktree(repoDir, rootDir, 'merged-elsewhere');
    await commitFile(wt.path, 'elsewhere.txt', 'done\n', 'finish work');
    expect((await mergeWorktree(wt)).ok).toBe(true);
    await runGit(['checkout', '-q', '-b', 'other', 'HEAD~1'], repoDir);

    await removeWorktree(wt);

    expect(await pathExists(wt.path)).toBe(false);
    expect(await branchExists(repoDir, wt.branch)).toBe(false);
  });

  it('rolls back the worktree folder and its new branch when git worktree add fails', async () => {
    await fs.writeFile(path.join(repoDir, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

    await expect(createWorktree(repoDir, rootDir, 'hook-fails')).rejects.toThrow(/Could not create worktree/);

    expect(await pathExists(path.join(rootDir, '.ai-worktrees', 'demo-repo-hook-fails'))).toBe(false);
    expect(await branchExists(repoDir, 'ai/hook-fails')).toBe(false);
    expect(await runGit(['worktree', 'list', '--porcelain'], repoDir)).not.toContain('hook-fails');
  });
});

describe('worktree merge and remove over WS and SessionManager', () => {
  let tempDir: string;
  let rootDir: string;
  let repoDir: string;
  let dataDir: string;
  let rootsFile: string;

  beforeEach(async () => {
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-merge-ws-')));
    rootDir = path.join(tempDir, 'workspace');
    repoDir = path.join(rootDir, 'demo-repo');
    dataDir = path.join(tempDir, 'data');
    rootsFile = path.join(tempDir, 'roots');
    await fs.mkdir(rootDir, { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });
    await initGitRepo(repoDir, 'main');
    await fs.writeFile(rootsFile, `${rootDir}\n`, 'utf8');
  });

  afterEach(async () => {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('merges and removes a session worktree via WS, logging merge and worktree.removed events', async () => {
    const server = await startServer({
      dataDir,
      aiHome,
      rootsFile,
      baseEnv: {
        ...process.env,
        AI_ORCHESTRATOR_FAKE_AGENT: path.join(scenariosDir, 'hello.json'),
      },
    });

    try {
      const { ws, waitForEvent } = await connectWs(server.port, server.token);

      const createCmd: ClientCommand = {
        type: 'session.create',
        requestId: 'req-create',
        repo: repoDir,
        choice: { kind: 'worktree', slug: 'ws-merge' },
        team: AGY_TEAM,
        prompt: 'Implement ws merge test',
      };
      ws.send(JSON.stringify(createCmd));

      const createdEvt = await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.requestId === 'req-create',
      );
      const sessionId = createdEvt.session.id;
      const checkout = createdEvt.session.checkout;
      expect(checkout.kind).toBe('worktree');
      if (checkout.kind !== 'worktree') {
        return;
      }

      await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.session.id === sessionId && e.session.status === 'idle',
      );

      const initialBase = (await runGit(['rev-parse', 'HEAD'], repoDir)).trim();
      expect(await fetchMergePreview(server, sessionId)).toMatchObject({
        ok: true,
        nothingToMerge: true,
        summary: { commitCount: 0, changedFileCount: 0, commits: [] },
      });

      await commitFile(checkout.path, 'ws-file.txt', 'merged via ws\n', 'worktree commit');
      const reviewed = await fetchMergePreview(server, sessionId);
      expect(reviewed).toMatchObject({
        ok: true,
        summary: { commitCount: 1, changedFileCount: 1, commits: [{ subject: 'worktree commit' }] },
      });

      ws.send(JSON.stringify({ type: 'worktree.merge', requestId: 'req-unconfirmed', sessionId }));
      const unconfirmed = await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'command.error' }> =>
          e.type === 'command.error' && e.requestId === 'req-unconfirmed',
      );
      expect(unconfirmed.message).toMatch(/preview is required/i);
      expect((await runGit(['rev-parse', 'HEAD'], repoDir)).trim()).toBe(initialBase);

      await commitFile(checkout.path, 'second.txt', 'another change\n', 'advance worktree');
      ws.send(JSON.stringify({
        type: 'worktree.merge', requestId: 'req-stale-source', sessionId, previewId: getPreviewId(reviewed),
      } satisfies ClientCommand));
      const staleSource = await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'worktree.result' }> =>
          e.type === 'worktree.result' && e.requestId === 'req-stale-source',
      );
      expect(staleSource).toMatchObject({ ok: false, reason: 'stale-preview' });
      expect((await runGit(['rev-parse', 'HEAD'], repoDir)).trim()).toBe(initialBase);

      const secondPreview = await fetchMergePreview(server, sessionId);
      const advancedBase = await commitFile(repoDir, 'main.txt', 'target update\n', 'advance target');
      ws.send(JSON.stringify({
        type: 'worktree.merge', requestId: 'req-stale-base', sessionId, previewId: getPreviewId(secondPreview),
      } satisfies ClientCommand));
      const staleBase = await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'worktree.result' }> =>
          e.type === 'worktree.result' && e.requestId === 'req-stale-base',
      );
      expect(staleBase).toMatchObject({ ok: false, reason: 'stale-preview' });
      expect((await runGit(['rev-parse', 'HEAD'], repoDir)).trim()).toBe(advancedBase);

      const cleanPreview = await fetchMergePreview(server, sessionId);
      const uncommittedPath = path.join(checkout.path, 'wip.txt');
      await fs.writeFile(uncommittedPath, 'uncommitted\n');
      ws.send(JSON.stringify({
        type: 'worktree.merge', requestId: 'req-dirty-worktree', sessionId, previewId: getPreviewId(cleanPreview),
      } satisfies ClientCommand));
      const dirtyWorktree = await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'worktree.result' }> =>
          e.type === 'worktree.result' && e.requestId === 'req-dirty-worktree',
      );
      expect(dirtyWorktree).toMatchObject({ ok: false, reason: 'dirty-worktree', files: ['wip.txt'] });
      expect(await fs.readFile(uncommittedPath, 'utf8')).toBe('uncommitted\n');
      expect((await runGit(['rev-parse', 'HEAD'], repoDir)).trim()).toBe(advancedBase);
      await fs.unlink(uncommittedPath);
      const previewId = getPreviewId(await fetchMergePreview(server, sessionId));

      ws.send(
        JSON.stringify({
          type: 'worktree.merge',
          requestId: 'req-merge-1',
          sessionId,
          previewId,
        } satisfies ClientCommand),
      );

      const mergeResult = await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'worktree.result' }> =>
          e.type === 'worktree.result' && e.requestId === 'req-merge-1',
      );
      expect(mergeResult.ok).toBe(true);
      expect(mergeResult.action).toBe('merge');
      expect(mergeResult.commit).toBe((await runGit(['rev-parse', 'HEAD'], repoDir)).trim());
      expect(await fs.readFile(path.join(repoDir, 'second.txt'), 'utf8')).toBe('another change\n');

      ws.send(JSON.stringify({ type: 'worktree.merge', requestId: 'req-merge-replay', sessionId, previewId } satisfies ClientCommand));
      const replay = await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'command.error' }> =>
          e.type === 'command.error' && e.requestId === 'req-merge-replay',
      );
      expect(replay.message).toMatch(/open a new merge preview/i);

      ws.send(
        JSON.stringify({
          type: 'worktree.remove',
          requestId: 'req-remove-1',
          sessionId,
        } satisfies ClientCommand),
      );

      const removeResult = await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'worktree.result' }> =>
          e.type === 'worktree.result' && e.requestId === 'req-remove-1',
      );
      expect(removeResult.ok).toBe(true);
      expect(removeResult.action).toBe('remove');
      expect(await pathExists(checkout.path)).toBe(false);
      expect(await branchExists(repoDir, checkout.branch)).toBe(false);

      const eventsRes = await fetch(`http://127.0.0.1:${server.port}/api/sessions/${sessionId}/events`, {
        headers: { Authorization: `Bearer ${server.token}` },
      });
      const events = (await eventsRes.json()) as LoggedEvent[];

      const mergeEvent = events.find((e) => e.dir === 'app' && e.kind === 'merge');
      expect(mergeEvent).toBeDefined();
      expect(mergeEvent?.payload).toMatchObject({
        branch: checkout.branch,
        base: checkout.base,
        commit: mergeResult.commit,
      });

      const removedEvent = events.find((e) => e.dir === 'app' && e.kind === 'worktree.removed');
      expect(removedEvent).toBeDefined();
      expect(removedEvent?.payload).toMatchObject({
        branch: checkout.branch,
        base: checkout.base,
        path: checkout.path,
      });

      ws.close();
    } finally {
      await server.close();
    }
  }, 15_000);

  it('refuses worktree.remove while the session is live', async () => {
    const server = await startServer({
      dataDir,
      aiHome,
      rootsFile,
      baseEnv: {
        ...process.env,
        AI_ORCHESTRATOR_FAKE_AGENT: path.join(scenariosDir, 'permission.json'),
      },
    });

    try {
      const { ws, waitForEvent } = await connectWs(server.port, server.token);

      ws.send(
        JSON.stringify({
          type: 'session.create',
          requestId: 'req-live',
          repo: repoDir,
          choice: { kind: 'worktree', slug: 'live-wt' },
          team: AGY_TEAM,
          prompt: 'Hold session waiting',
        } satisfies ClientCommand),
      );

      const createdEvt = await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.requestId === 'req-live',
      );
      const sessionId = createdEvt.session.id;

      await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.session.id === sessionId && e.session.status === 'waiting',
      );

      ws.send(
        JSON.stringify({
          type: 'worktree.remove',
          requestId: 'req-remove-live',
          sessionId,
        } satisfies ClientCommand),
      );

      const errEvent = await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'command.error' }> =>
          e.type === 'command.error' && e.requestId === 'req-remove-live',
      );
      expect(errEvent.message).toMatch(/active|live|close|wait/i);

      ws.send(
        JSON.stringify({
          type: 'worktree.merge',
          requestId: 'req-merge-live',
          sessionId,
          previewId: 'unavailable-while-live',
        } satisfies ClientCommand),
      );

      const mergeLiveErr = await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'command.error' }> =>
          e.type === 'command.error' && e.requestId === 'req-merge-live',
      );
      expect(mergeLiveErr.message).toMatch(/finish|active|live|wait/i);

      ws.close();
    } finally {
      await server.close();
    }
  });

  it('refuses worktree.merge while another session runs a turn in the main checkout', async () => {
    const server = await startServer({
      dataDir,
      aiHome,
      rootsFile,
      baseEnv: {
        ...process.env,
        AI_ORCHESTRATOR_FAKE_AGENT: path.join(scenariosDir, 'permission.json'),
      },
    });

    try {
      const { ws, waitForEvent } = await connectWs(server.port, server.token);
      const startWaitingSession = async (requestId: string, choice: Extract<ClientCommand, { type: 'session.create' }>['choice']) => {
        ws.send(JSON.stringify({
          type: 'session.create', requestId, repo: repoDir, choice, team: AGY_TEAM, prompt: 'Run echo recorded',
        } satisfies ClientCommand));
        const created = await waitForEvent(
          (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
            e.type === 'session.updated' && e.requestId === requestId,
        );
        const permission = await waitForEvent(
          (e): e is Extract<ServerEvent, { type: 'permission.request' }> =>
            e.type === 'permission.request' && e.sessionId === created.session.id,
        );
        return { session: created.session, permissionId: permission.permissionId };
      };
      const finishTurn = async (sessionId: string, permissionId: string) => {
        ws.send(JSON.stringify({
          type: 'permission.answer', requestId: `answer-${sessionId}`, sessionId, permissionId, optionId: 'allow',
        } satisfies ClientCommand));
        await waitForEvent(
          (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
            e.type === 'session.updated' && e.session.id === sessionId && e.session.status === 'idle',
        );
      };

      const worktreeSession = await startWaitingSession('req-worktree', { kind: 'worktree', slug: 'busy-main' });
      await finishTurn(worktreeSession.session.id, worktreeSession.permissionId);
      const checkout = worktreeSession.session.checkout;
      if (checkout.kind !== 'worktree') throw new Error('Expected a worktree checkout');
      await commitFile(checkout.path, 'busy.txt', 'from worktree\n', 'worktree commit');
      const previewId = getPreviewId(await fetchMergePreview(server, worktreeSession.session.id));

      const mainSession = await startWaitingSession('req-main', { kind: 'current' });
      const headBefore = (await runGit(['rev-parse', 'HEAD'], repoDir)).trim();
      ws.send(JSON.stringify({
        type: 'worktree.merge', requestId: 'req-merge-busy', sessionId: worktreeSession.session.id, previewId,
      } satisfies ClientCommand));
      const busy = await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'command.error' }> =>
          e.type === 'command.error' && e.requestId === 'req-merge-busy',
      );
      expect(busy.message).toMatch(/Checkout is already in use by live session/);
      expect((await runGit(['rev-parse', 'HEAD'], repoDir)).trim()).toBe(headBefore);
      expect(await pathExists(path.join(repoDir, 'busy.txt'))).toBe(false);

      await finishTurn(mainSession.session.id, mainSession.permissionId);
      ws.send(JSON.stringify({
        type: 'worktree.merge', requestId: 'req-merge-free', sessionId: worktreeSession.session.id, previewId,
      } satisfies ClientCommand));
      const merged = await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'worktree.result' }> =>
          e.type === 'worktree.result' && e.requestId === 'req-merge-free',
      );
      expect(merged).toMatchObject({ ok: true, action: 'merge' });
      expect(await fs.readFile(path.join(repoDir, 'busy.txt'), 'utf8')).toBe('from worktree\n');

      ws.close();
    } finally {
      await server.close();
    }
  }, 15_000);

  it('reports merge conflicts via worktree.result and refuses removing an unmerged branch via WS', async () => {
    const server = await startServer({
      dataDir,
      aiHome,
      rootsFile,
      baseEnv: {
        ...process.env,
        AI_ORCHESTRATOR_FAKE_AGENT: path.join(scenariosDir, 'hello.json'),
      },
    });

    try {
      const { ws, waitForEvent } = await connectWs(server.port, server.token);

      ws.send(
        JSON.stringify({
          type: 'session.create',
          requestId: 'req-conflict-create',
          repo: repoDir,
          choice: { kind: 'worktree', slug: 'ws-conflict' },
          team: AGY_TEAM,
          prompt: 'Conflict and unmerged test',
        } satisfies ClientCommand),
      );

      const createdEvt = await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.requestId === 'req-conflict-create',
      );
      const sessionId = createdEvt.session.id;
      const checkout = createdEvt.session.checkout;
      expect(checkout.kind).toBe('worktree');
      if (checkout.kind !== 'worktree') {
        return;
      }

      await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.session.id === sessionId && e.session.status === 'idle',
      );

      await commitFile(checkout.path, 'README.md', 'worktree conflict line\n', 'wt change');
      await commitFile(repoDir, 'README.md', 'main conflict line\n', 'main change');
      const previewId = getPreviewId(await fetchMergePreview(server, sessionId));

      ws.send(
        JSON.stringify({
          type: 'worktree.merge',
          requestId: 'req-conflict-merge',
          sessionId,
          previewId,
        } satisfies ClientCommand),
      );

      const conflictResult = await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'worktree.result' }> =>
          e.type === 'worktree.result' && e.requestId === 'req-conflict-merge',
      );
      expect(conflictResult).toMatchObject({
        type: 'worktree.result',
        sessionId,
        action: 'merge',
        ok: false,
        reason: 'conflict',
        files: ['README.md'],
      });

      ws.send(
        JSON.stringify({
          type: 'worktree.remove',
          requestId: 'req-unmerged-remove',
          sessionId,
        } satisfies ClientCommand),
      );

      const removeErr = await waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'command.error' }> =>
          e.type === 'command.error' && e.requestId === 'req-unmerged-remove',
      );
      expect(removeErr.message).toMatch(/not fully merged|branch -d/i);
      expect(await branchExists(repoDir, checkout.branch)).toBe(true);
      expect(await pathExists(checkout.path)).toBe(true);

      const eventsRes = await fetch(`http://127.0.0.1:${server.port}/api/sessions/${sessionId}/events`, {
        headers: { Authorization: `Bearer ${server.token}` },
      });
      const events = (await eventsRes.json()) as LoggedEvent[];
      expect(events.some((e) => e.dir === 'app' && e.kind === 'merge')).toBe(false);
      expect(events.some((e) => e.dir === 'app' && e.kind === 'worktree.removed')).toBe(false);

      ws.close();
    } finally {
      await server.close();
    }
  });
});
