import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { inspectWorktree, mergeWorktree, removeWorktree, resolveCheckout } from '../../server/git/checkouts.js';
import { startServer } from '../../server/index.js';
import { prepareAttachments } from '../../server/sessions/attachments.js';
import { SessionManager } from '../../server/sessions/sessionManager.js';
import { SessionStore } from '../../server/sessions/sessionStore.js';
import { seedSubscriptions } from '../../server/subscriptions/seed.js';
import { parseClientCommand } from '../../server/ws.js';
import { MAX_ATTACHMENT_BYTES } from '../../shared/attachmentLimits.js';
import type { ClientCommand, ServerEvent } from '../../shared/protocol.js';
import type { Checkout, Team, WorktreeStatus } from '../../shared/types.js';

const execFileAsync = promisify(execFile);
const aiHome = path.resolve(import.meta.dirname, '../../..');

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
  sendCommand: (cmd: ClientCommand) => void;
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
    const sendCommand = (cmd: ClientCommand) => {
      ws.send(JSON.stringify(cmd));
    };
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
    ws.once('open', () => resolve({ ws, received, sendCommand, waitForEvent }));
    ws.once('error', reject);
  });
}

describe('parseClientCommand lifecycle commands', () => {
  it('accepts a trimmed session title and rejects empty, oversized, and multiline titles', () => {
    const base = { type: 'session.rename', requestId: 'rename-request', sessionId: 's1' };
    for (const title of [null, '', '   ', 'a'.repeat(121), 'one\ntwo', 'one\u2028two']) {
      expect(parseClientCommand(JSON.stringify({ ...base, title }))).toMatchObject({
        requestId: base.requestId, error: expect.stringContaining('session title'),
      });
    }
    expect(parseClientCommand(JSON.stringify({ ...base, title: '  Updated title  ' }))).toEqual({
      command: { ...base, title: 'Updated title' },
    });
  });

  it('parses valid session.markDone, session.reopen, and session.delete payloads', () => {
    expect(
      parseClientCommand(
        JSON.stringify({
          type: 'session.markDone',
          requestId: 'r1',
          sessionId: 's1',
          removeWorktree: false,
        }),
      ),
    ).toEqual({
      command: {
        type: 'session.markDone',
        requestId: 'r1',
        sessionId: 's1',
        removeWorktree: false,
      },
    });

    expect(
      parseClientCommand(
        JSON.stringify({
          type: 'session.markDone',
          requestId: 'r2',
          sessionId: 's1',
          removeWorktree: true,
          force: true,
        }),
      ),
    ).toEqual({
      command: {
        type: 'session.markDone',
        requestId: 'r2',
        sessionId: 's1',
        removeWorktree: true,
        force: true,
      },
    });

    expect(
      parseClientCommand(
        JSON.stringify({
          type: 'session.reopen',
          requestId: 'r3',
          sessionId: 's1',
        }),
      ),
    ).toEqual({
      command: {
        type: 'session.reopen',
        requestId: 'r3',
        sessionId: 's1',
      },
    });

    expect(
      parseClientCommand(
        JSON.stringify({
          type: 'session.delete',
          requestId: 'r4',
          sessionId: 's1',
          removeWorktree: true,
          force: false,
        }),
      ),
    ).toEqual({
      command: {
        type: 'session.delete',
        requestId: 'r4',
        sessionId: 's1',
        removeWorktree: true,
        force: false,
      },
    });
  });

  it('rejects invalid payloads for session.markDone, session.reopen, and session.delete', () => {
    expect(
      parseClientCommand(JSON.stringify({ type: 'session.markDone', requestId: 'r1', sessionId: '', removeWorktree: false })),
    ).toMatchObject({ requestId: 'r1', error: expect.any(String) });

    expect(
      parseClientCommand(JSON.stringify({ type: 'session.markDone', requestId: 'r2', sessionId: 's1' })),
    ).toMatchObject({ requestId: 'r2', error: expect.any(String) });

    expect(
      parseClientCommand(
        JSON.stringify({ type: 'session.markDone', requestId: 'r3', sessionId: 's1', removeWorktree: true, force: 'yes' }),
      ),
    ).toMatchObject({ requestId: 'r3', error: expect.any(String) });

    expect(
      parseClientCommand(JSON.stringify({ type: 'session.reopen', requestId: 'r4', sessionId: '' })),
    ).toMatchObject({ requestId: 'r4', error: expect.any(String) });

    expect(
      parseClientCommand(JSON.stringify({ type: 'session.delete', requestId: 'r5', sessionId: 's1', removeWorktree: 'true' })),
    ).toMatchObject({ requestId: 'r5', error: expect.any(String) });

    expect(
      parseClientCommand(
        JSON.stringify({ type: 'session.delete', requestId: 'r6', sessionId: 's1', removeWorktree: true, force: 1 }),
      ),
    ).toMatchObject({ requestId: 'r6', error: expect.any(String) });
  });
});

describe('inspectWorktree', () => {
  let tempDir: string;
  let rootDir: string;
  let repoDir: string;

  beforeEach(async () => {
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-inspect-wt-')));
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

  it('reports clean merged, dirty, unmerged, missing, and main checkout statuses', async () => {
    const wt = await createWorktree(repoDir, rootDir, 'inspect-case');

    const initial = await inspectWorktree(wt);
    expect(initial).toEqual({
      isWorktree: true,
      exists: true,
      dirty: false,
      unmerged: false,
      dirtyFiles: [],
      unmergedCommits: 0,
      checkoutUnmergedCommits: 0,
    });

    await fs.writeFile(path.join(wt.path, 'dirty.txt'), 'uncommitted\n', 'utf8');
    const dirtyStatus = await inspectWorktree(wt);
    expect(dirtyStatus.dirty).toBe(true);
    expect(dirtyStatus.dirtyFiles).toContain('dirty.txt');
    expect(dirtyStatus.unmerged).toBe(false);

    await commitFile(wt.path, 'dirty.txt', 'committed\n', 'worktree commit');
    const unmergedStatus = await inspectWorktree(wt);
    expect(unmergedStatus).toEqual({
      isWorktree: true,
      exists: true,
      dirty: false,
      unmerged: true,
      dirtyFiles: [],
      unmergedCommits: 1,
      checkoutUnmergedCommits: 1,
    });

    const mergeResult = await mergeWorktree(wt);
    expect(mergeResult.ok).toBe(true);
    const mergedStatus = await inspectWorktree(wt);
    expect(mergedStatus).toEqual({
      isWorktree: true,
      exists: true,
      dirty: false,
      unmerged: false,
      dirtyFiles: [],
      unmergedCommits: 0,
      checkoutUnmergedCommits: 0,
    });

    const missingBaseStatus = await inspectWorktree({ ...wt, base: 'missing-base' });
    expect(missingBaseStatus.unmerged).toBe(true);
    expect(missingBaseStatus.unmergedCommits).toBe(1);
    expect(missingBaseStatus.checkoutUnmergedCommits).toBeUndefined();

    await removeWorktree(wt);
    const missingStatus = await inspectWorktree(wt);
    expect(missingStatus).toEqual({
      isWorktree: true,
      exists: false,
      dirty: false,
      unmerged: false,
      dirtyFiles: [],
      unmergedCommits: 0,
    });

    const mainCheckout: WorktreeCheckout = {
      kind: 'worktree',
      path: repoDir,
      branch: 'main',
      base: 'main',
      repo: repoDir,
    };
    expect(await inspectWorktree(mainCheckout)).toEqual({
      isWorktree: false,
      exists: false,
      dirty: false,
      unmerged: false,
      dirtyFiles: [],
      unmergedCommits: 0,
    });
    await expect(removeWorktree(mainCheckout)).rejects.toThrow(/main repository checkout/i);
  });
});

describe('session lifecycle WS and HTTP integration', () => {
  let tempDir: string;
  let rootDir: string;
  let repoDir: string;
  let dataDir: string;
  let rootsFile: string;
  let scenarioPath: string;
  let slowScenarioPath: string;

  beforeEach(async () => {
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-lifecycle-')));
    rootDir = path.join(tempDir, 'workspace');
    repoDir = path.join(rootDir, 'demo-repo');
    dataDir = path.join(tempDir, 'data');
    rootsFile = path.join(tempDir, 'roots');
    scenarioPath = path.join(tempDir, 'quick.json');
    slowScenarioPath = path.join(tempDir, 'slow.json');
    await fs.mkdir(rootDir, { recursive: true });
    await initGitRepo(repoDir, 'main');
    await fs.writeFile(rootsFile, `${rootDir}\n`, 'utf8');
    await fs.writeFile(
      scenarioPath,
      JSON.stringify({
        steps: [
          { expect: 'prompt' },
          { send: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } },
          { stop: 'end_turn' },
          { expect: 'prompt' },
          { send: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reopened' } } },
          { stop: 'end_turn' },
        ],
      }),
      'utf8',
    );
    await fs.writeFile(
      slowScenarioPath,
      JSON.stringify({
        steps: [
          { expect: 'prompt' },
          { waitMs: 10000 },
          { stop: 'end_turn' },
        ],
      }),
      'utf8',
    );
  });

  afterEach(async () => {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('marks a running session done, stops the agent, reopens on command and prompt, and never removes main checkout', async () => {
    const server = await startServer({
      dataDir,
      aiHome,
      rootsFile,
      baseEnv: { ...process.env, AI_ORCHESTRATOR_FAKE_AGENT: slowScenarioPath },
    });
    const client = await connectWs(server.port, server.token);
    try {
      client.sendCommand({
        type: 'session.create',
        requestId: 'create-1',
        repo: repoDir,
        choice: { kind: 'current' },
        team: AGY_TEAM,
        prompt: 'Long running task',
      });

      const created = await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.requestId === 'create-1',
      );
      const sessionId = created.session.id;

      await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.session.id === sessionId && e.session.status === 'running',
      );
      expect(server.getActiveSessionCount()).toBe(1);

      client.sendCommand({
        type: 'session.markDone',
        requestId: 'done-1',
        sessionId,
        removeWorktree: true,
      });

      const marked = await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.requestId === 'done-1',
      );
      expect(marked.session.doneAt).toEqual(expect.any(String));
      expect(marked.session.status).toBe('idle');
      expect(server.getActiveSessionCount()).toBe(0);
      expect(await pathExists(repoDir)).toBe(true);

      client.sendCommand({
        type: 'session.reopen',
        requestId: 'reopen-1',
        sessionId,
      });
      const reopened = await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.requestId === 'reopen-1',
      );
      expect(reopened.session.doneAt).toBeNull();

      client.sendCommand({
        type: 'session.markDone',
        requestId: 'done-2',
        sessionId,
        removeWorktree: false,
      });
      const markedAgain = await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.requestId === 'done-2',
      );
      expect(markedAgain.session.doneAt).toEqual(expect.any(String));

      client.sendCommand({
        type: 'session.prompt',
        requestId: 'prompt-reopen',
        sessionId,
        text: 'Continue working',
      });
      const reopenedByPrompt = await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' &&
          e.session.id === sessionId &&
          e.session.doneAt === null &&
          e.session.updatedAt !== markedAgain.session.updatedAt,
      );
      expect(reopenedByPrompt.session.doneAt).toBeNull();
    } finally {
      client.ws.close();
      await server.close();
    }
  });

  it('sends a prompt to a reopened session that is idle but not open', async () => {
    const server = await startServer({
      dataDir,
      aiHome,
      rootsFile,
      baseEnv: { ...process.env, AI_ORCHESTRATOR_FAKE_AGENT: scenarioPath },
    });
    const client = await connectWs(server.port, server.token);
    try {
      client.sendCommand({
        type: 'session.create',
        requestId: 'create-reopen',
        repo: repoDir,
        choice: { kind: 'current' },
        team: AGY_TEAM,
        prompt: 'First task',
      });
      const created = await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.requestId === 'create-reopen',
      );
      const sessionId = created.session.id;
      await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.session.id === sessionId && e.session.status === 'idle',
      );

      client.sendCommand({ type: 'session.markDone', requestId: 'done-reopen', sessionId, removeWorktree: false });
      await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.requestId === 'done-reopen',
      );
      client.sendCommand({ type: 'session.reopen', requestId: 'reopen-idle', sessionId });
      const reopened = await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.requestId === 'reopen-idle',
      );
      expect(reopened.session.doneAt).toBeNull();
      expect(server.getActiveSessionCount()).toBe(0);

      client.received.splice(0);
      client.sendCommand({ type: 'session.prompt', requestId: 'prompt-after-reopen', sessionId, text: 'Continue' });
      await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.session.id === sessionId && e.session.status === 'running',
      );
      expect(client.received.some((e) => e.type === 'command.error' && e.requestId === 'prompt-after-reopen')).toBe(false);
    } finally {
      client.ws.close();
      await server.close();
    }
  });

  it('tells the sender when the first and later prompts are handed to the agent', async () => {
    const server = await startServer({
      dataDir,
      aiHome,
      rootsFile,
      baseEnv: { ...process.env, AI_ORCHESTRATOR_FAKE_AGENT: scenarioPath },
    });
    const client = await connectWs(server.port, server.token);
    try {
      client.sendCommand({
        type: 'session.create',
        requestId: 'create-accept',
        repo: repoDir,
        choice: { kind: 'current' },
        team: AGY_TEAM,
        prompt: 'First task',
      });
      const created = await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.requestId === 'create-accept',
      );
      const sessionId = created.session.id;
      const firstAccepted = await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'prompt.accepted' }> =>
          e.type === 'prompt.accepted' && e.requestId === 'create-accept',
      );
      expect(firstAccepted.sessionId).toBe(sessionId);
      await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.session.id === sessionId && e.session.status === 'idle',
      );

      client.sendCommand({ type: 'session.prompt', requestId: 'prompt-accept', sessionId, text: 'Second task' });
      const accepted = await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'prompt.accepted' }> =>
          e.type === 'prompt.accepted' && e.requestId === 'prompt-accept',
      );
      expect(accepted.sessionId).toBe(sessionId);
      expect(client.received.some((e) => e.type === 'command.error')).toBe(false);
    } finally {
      client.ws.close();
      await server.close();
    }
  });

  it('rejects a new session whose attachment is over the size limit before creating it', async () => {
    const bigFile = path.join(tempDir, 'big.bin');
    const handle = await fs.open(bigFile, 'w');
    await handle.truncate(MAX_ATTACHMENT_BYTES + 1);
    await handle.close();
    const server = await startServer({
      dataDir,
      aiHome,
      rootsFile,
      baseEnv: { ...process.env, AI_ORCHESTRATOR_FAKE_AGENT: scenarioPath },
    });
    const client = await connectWs(server.port, server.token);
    try {
      client.sendCommand({
        type: 'session.create',
        requestId: 'create-big',
        repo: repoDir,
        choice: { kind: 'current' },
        team: AGY_TEAM,
        prompt: 'Read this file',
        attachments: [{ name: 'big.bin', mimeType: 'application/octet-stream', size: MAX_ATTACHMENT_BYTES + 1, path: bigFile }],
      });
      const rejected = await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'command.error' }> =>
          e.type === 'command.error' && e.requestId === 'create-big',
      );
      expect(rejected.message).toMatch(/cannot be attached/);
      const sessions = (await (await fetch(`http://127.0.0.1:${server.port}/api/sessions`, {
        headers: { Authorization: `Bearer ${server.token}` },
      })).json()) as unknown[];
      expect(sessions).toEqual([]);
      expect(client.received.some((e) => e.type === 'session.updated')).toBe(false);
    } finally {
      client.ws.close();
      await server.close();
    }
  });

  it('reports a first prompt that fails after the session starts', async () => {
    const header = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header);
    header.writeUInt32BE(5000, 16);
    header.writeUInt32BE(5000, 20);
    const server = await startServer({
      dataDir,
      aiHome,
      rootsFile,
      baseEnv: { ...process.env, AI_ORCHESTRATOR_FAKE_AGENT: scenarioPath },
    });
    const client = await connectWs(server.port, server.token);
    try {
      client.sendCommand({
        type: 'session.create',
        requestId: 'create-bad-image',
        repo: repoDir,
        choice: { kind: 'current' },
        team: AGY_TEAM,
        prompt: 'Look at this',
        attachments: [{ name: 'broken.png', mimeType: 'image/png', size: header.length, dataBase64: header.toString('base64') }],
      });
      const created = await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.requestId === 'create-bad-image',
      );
      const failure = await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'command.error' }> =>
          e.type === 'command.error' && e.requestId === 'create-bad-image',
      );
      expect(failure.message).toMatch(/first prompt failed/i);
      const logged = await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.event' }> =>
          e.type === 'session.event' && e.sessionId === created.session.id && e.event.kind === 'status' &&
          (e.event.payload as { status?: unknown }).status === 'error',
      );
      expect((logged.event.payload as { message?: unknown }).message).toBe(failure.message);
    } finally {
      client.ws.close();
      await server.close();
    }
  });

  it('guards dirty/unmerged worktrees on markDone and supports force removal and worktree-status HTTP endpoint', async () => {
    const server = await startServer({
      dataDir,
      aiHome,
      rootsFile,
      baseEnv: { ...process.env, AI_ORCHESTRATOR_FAKE_AGENT: scenarioPath },
    });
    const client = await connectWs(server.port, server.token);
    const headers = { Authorization: `Bearer ${server.token}` };
    try {
      const missingRes = await fetch(`http://127.0.0.1:${server.port}/api/sessions/nonexistent/worktree-status`, {
        headers,
      });
      expect(missingRes.status).toBe(404);

      client.sendCommand({
        type: 'session.create',
        requestId: 'wt-clean',
        repo: repoDir,
        choice: { kind: 'worktree', slug: 'clean-wt' },
        team: AGY_TEAM,
        prompt: 'Clean worktree task',
      });
      const cleanCreated = await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.requestId === 'wt-clean',
      );
      const cleanId = cleanCreated.session.id;
      const cleanCheckout = cleanCreated.session.checkout as WorktreeCheckout;
      await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.session.id === cleanId && e.session.status === 'idle',
      );

      const cleanStatusRes = await fetch(`http://127.0.0.1:${server.port}/api/sessions/${cleanId}/worktree-status`, {
        headers,
      });
      expect(cleanStatusRes.status).toBe(200);
      expect((await cleanStatusRes.json()) as WorktreeStatus).toEqual({
        isWorktree: true,
        exists: true,
        dirty: false,
        unmerged: false,
        dirtyFiles: [],
        unmergedCommits: 0,
        checkoutUnmergedCommits: 0,
      });

      client.sendCommand({
        type: 'session.markDone',
        requestId: 'done-clean',
        sessionId: cleanId,
        removeWorktree: true,
      });
      const doneClean = await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.requestId === 'done-clean',
      );
      expect(doneClean.session.doneAt).toEqual(expect.any(String));
      expect(await pathExists(cleanCheckout.path)).toBe(false);
      expect(await branchExists(repoDir, cleanCheckout.branch)).toBe(false);

      client.sendCommand({
        type: 'session.create',
        requestId: 'wt-dirty',
        repo: repoDir,
        choice: { kind: 'worktree', slug: 'dirty-wt' },
        team: AGY_TEAM,
        prompt: 'Dirty worktree task',
      });
      const dirtyCreated = await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.requestId === 'wt-dirty',
      );
      const dirtyId = dirtyCreated.session.id;
      const dirtyCheckout = dirtyCreated.session.checkout as WorktreeCheckout;
      await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.session.id === dirtyId && e.session.status === 'idle',
      );

      await commitFile(dirtyCheckout.path, 'feat.txt', 'v1\n', 'unmerged commit');
      await fs.writeFile(path.join(dirtyCheckout.path, 'wip.txt'), 'wip\n', 'utf8');

      const dirtyStatusRes = await fetch(`http://127.0.0.1:${server.port}/api/sessions/${dirtyId}/worktree-status`, {
        headers,
      });
      expect(dirtyStatusRes.status).toBe(200);
      const dirtyStatus = (await dirtyStatusRes.json()) as WorktreeStatus;
      expect(dirtyStatus.dirty).toBe(true);
      expect(dirtyStatus.unmerged).toBe(true);
      expect(dirtyStatus.dirtyFiles).toContain('wip.txt');
      expect(dirtyStatus.unmergedCommits).toBe(1);
      expect(dirtyStatus.checkoutUnmergedCommits).toBe(1);

      client.sendCommand({
        type: 'session.markDone',
        requestId: 'done-dirty-refused',
        sessionId: dirtyId,
        removeWorktree: true,
      });
      const refused = await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'command.error' }> =>
          e.type === 'command.error' && e.requestId === 'done-dirty-refused',
      );
      expect(refused.message).toMatch(/uncommitted|unmerged/i);
      expect(await pathExists(dirtyCheckout.path)).toBe(true);

      const sessionsAfterRefusal = (await (
        await fetch(`http://127.0.0.1:${server.port}/api/sessions`, { headers })
      ).json()) as Array<{ id: string; doneAt: string | null }>;
      expect(sessionsAfterRefusal.find((s) => s.id === dirtyId)?.doneAt).toBeNull();

      client.sendCommand({
        type: 'session.markDone',
        requestId: 'done-dirty-force',
        sessionId: dirtyId,
        removeWorktree: true,
        force: true,
      });
      const forcedDone = await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.requestId === 'done-dirty-force',
      );
      expect(forcedDone.session.doneAt).toEqual(expect.any(String));
      expect(await pathExists(dirtyCheckout.path)).toBe(false);
      expect(await branchExists(repoDir, dirtyCheckout.branch)).toBe(false);
    } finally {
      client.ws.close();
      await server.close();
    }
  });

  it('stops a running session on delete, enforces worktree guard, deletes disk folder, and broadcasts session.deleted to all clients', async () => {
    const server = await startServer({
      dataDir,
      aiHome,
      rootsFile,
      baseEnv: { ...process.env, AI_ORCHESTRATOR_FAKE_AGENT: slowScenarioPath },
    });
    const clientA = await connectWs(server.port, server.token);
    const clientB = await connectWs(server.port, server.token);
    try {
      clientA.sendCommand({
        type: 'session.create',
        requestId: 'del-create',
        repo: repoDir,
        choice: { kind: 'worktree', slug: 'delete-me' },
        team: AGY_TEAM,
        prompt: 'Session to delete',
      });

      const created = await clientA.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.requestId === 'del-create',
      );
      const sessionId = created.session.id;
      const checkout = created.session.checkout as WorktreeCheckout;

      await clientA.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.session.id === sessionId && e.session.status === 'running',
      );
      expect(server.getActiveSessionCount()).toBe(1);

      await fs.writeFile(path.join(checkout.path, 'unsaved.txt'), 'unsaved\n', 'utf8');

      clientA.sendCommand({
        type: 'session.delete',
        requestId: 'del-refused',
        sessionId,
        removeWorktree: true,
      });
      const refused = await clientA.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'command.error' }> =>
          e.type === 'command.error' && e.requestId === 'del-refused',
      );
      expect(refused.message).toMatch(/uncommitted|unmerged/i);
      expect(server.getActiveSessionCount()).toBe(1);
      expect(await pathExists(path.join(dataDir, 'sessions', sessionId))).toBe(true);

      clientA.sendCommand({
        type: 'session.delete',
        requestId: 'del-force',
        sessionId,
        removeWorktree: true,
        force: true,
      });

      const [deletedA, deletedB] = await Promise.all([
        clientA.waitForEvent(
          (e): e is Extract<ServerEvent, { type: 'session.deleted' }> =>
            e.type === 'session.deleted' && e.sessionId === sessionId,
        ),
        clientB.waitForEvent(
          (e): e is Extract<ServerEvent, { type: 'session.deleted' }> =>
            e.type === 'session.deleted' && e.sessionId === sessionId,
        ),
      ]);

      expect(deletedA.requestId).toBe('del-force');
      expect(deletedB.sessionId).toBe(sessionId);
      expect(server.getActiveSessionCount()).toBe(0);
      expect(await pathExists(path.join(dataDir, 'sessions', sessionId))).toBe(false);
      expect(await pathExists(checkout.path)).toBe(false);
      expect(await branchExists(repoDir, checkout.branch)).toBe(false);
    } finally {
      clientA.ws.close();
      clientB.ws.close();
      await server.close();
    }
  });
  it('removes the checkout copy of an attachment when the session is deleted', async () => {
    const pdf = path.join(tempDir, 'private.pdf');
    const pdfBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x00, 0x01]);
    await fs.writeFile(pdf, pdfBytes);
    const server = await startServer({
      dataDir,
      aiHome,
      rootsFile,
      baseEnv: { ...process.env, AI_ORCHESTRATOR_FAKE_AGENT: scenarioPath },
    });
    const client = await connectWs(server.port, server.token);
    try {
      client.sendCommand({
        type: 'session.create',
        requestId: 'create-attach',
        repo: repoDir,
        choice: { kind: 'current' },
        team: AGY_TEAM,
        prompt: 'Read this file',
        attachments: [{ name: 'private.pdf', mimeType: 'application/pdf', size: pdfBytes.length, path: pdf }],
      });
      const created = await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.updated' }> =>
          e.type === 'session.updated' && e.requestId === 'create-attach',
      );
      const sessionId = created.session.id;
      await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'prompt.accepted' }> =>
          e.type === 'prompt.accepted' && e.requestId === 'create-attach',
      );
      const attachmentsRoot = path.join(repoDir, '.ai-attachments');
      expect(await fs.readFile(path.join(attachmentsRoot, sessionId, 'private.pdf'))).toEqual(pdfBytes);

      client.sendCommand({ type: 'session.delete', requestId: 'delete-attach', sessionId, removeWorktree: false });
      await client.waitForEvent(
        (e): e is Extract<ServerEvent, { type: 'session.deleted' }> =>
          e.type === 'session.deleted' && e.requestId === 'delete-attach',
      );

      expect(await pathExists(path.join(dataDir, 'sessions', sessionId))).toBe(false);
      expect(await pathExists(attachmentsRoot)).toBe(false);
      expect(await pathExists(path.join(repoDir, 'README.md'))).toBe(true);
      expect(await pathExists(pdf)).toBe(true);
    } finally {
      client.ws.close();
      await server.close();
    }
  });

  it('waits for a pending attachment copy before close() and delete() finish', async () => {
    const pdf = path.join(tempDir, 'slow.pdf');
    const pdfBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x00, 0x01]);
    await fs.writeFile(pdf, pdfBytes);

    let signalStarted!: () => void;
    const copyStarted = new Promise<void>((resolve) => { signalStarted = resolve; });
    let releaseCopy!: () => void;
    const copyGate = new Promise<void>((resolve) => { releaseCopy = resolve; });
    let observedSignal: AbortSignal | undefined;

    const store = await SessionStore.open(dataDir);
    const manager = new SessionManager({
      store,
      aiHome,
      getRoots: async () => [tempDir],
      getSubscriptions: async () => seedSubscriptions(),
      baseEnv: { ...process.env, AI_ORCHESTRATOR_FAKE_AGENT: scenarioPath },
      prepareAttachments: async (opts) => {
        observedSignal = opts.signal;
        signalStarted();
        await copyGate;
        return prepareAttachments({ ...opts, signal: undefined });
      },
    });

    try {
      const created = await manager.create({
        repo: repoDir,
        choice: { kind: 'current' },
        team: AGY_TEAM,
        prompt: 'Read slow PDF',
        attachments: [{ name: 'slow.pdf', mimeType: 'application/pdf', size: pdfBytes.length, path: pdf }],
      });
      await copyStarted;

      let closeFinished = false;
      const closePromise = manager.close(created.id).then(() => {
        closeFinished = true;
      });
      let deleteFinished = false;
      const deletePromise = manager.delete(created.id, { removeWorktree: false }).then(() => {
        deleteFinished = true;
      });

      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(observedSignal?.aborted).toBe(true);
      expect(closeFinished).toBe(false);
      expect(deleteFinished).toBe(false);

      releaseCopy();
      await Promise.all([closePromise, deletePromise]);

      expect(closeFinished).toBe(true);
      expect(deleteFinished).toBe(true);
      expect(await pathExists(path.join(repoDir, '.ai-attachments'))).toBe(false);
      expect(await pathExists(path.join(dataDir, 'sessions', created.id))).toBe(false);
    } finally {
      releaseCopy?.();
      await manager.closeAll();
    }
  });
});
