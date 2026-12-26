import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AcpClient, type ClientHandlers } from '../../server/acp/acpClient.js';
import { adapterBootstrapArgs, buildLaunch } from '../../server/acp/launchers.js';
import type { Checkout, Subscription, Team } from '../../shared/types.js';

const aiHome = path.resolve(import.meta.dirname, '../../..');
const scenariosDir = path.resolve(import.meta.dirname, '../fake-agent/scenarios');

const sampleSubscription: Subscription = {
  id: 'agy',
  name: 'Antigravity',
  backend: 'agy',
  enabled: true,
  isDefault: true,
  configDir: null,
  preLaunchCommand: null,
  env: {},
  models: null,
  showQuota: true,
};

const sampleTeam: Team = {
  coordinator: { backend: 'agy', model: 'neon', effort: 'high', mode: 'auto' },
  implementers: [{ backend: 'opencode', maxEffort: 'high' }],
};

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

describe('AcpClient', () => {
  let tempDir: string;
  let checkout: Checkout;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-acp-'));
    checkout = { kind: 'current', path: tempDir, branch: 'main' };
  });

  afterAll(async () => {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  function launchForScenario(scenarioPath: string, team = sampleTeam) {
    return buildLaunch({
      team,
      checkout,
      aiHome,
      subscription: { ...sampleSubscription, backend: team.coordinator.backend },
      homeDir: os.homedir(),
      path: process.env.PATH ?? '/usr/bin:/bin',
      baseEnv: {
        ...process.env,
        AI_ORCHESTRATOR_FAKE_AGENT: scenarioPath,
      },
    });
  }

  it('streams chunks in order for hello scenario and records raw messages', async () => {
    const updates: Array<{ sessionId: string; update: unknown }> = [];
    const raw: Array<{ dir: 'in' | 'out'; message: unknown }> = [];
    const handlers: ClientHandlers = {
      onUpdate(sessionId, update) {
        updates.push({ sessionId, update });
      },
      async onPermission() {
        return { cancelled: true };
      },
      onRaw(dir, message) {
        raw.push({ dir, message });
      },
    };

    const client = await AcpClient.start(launchForScenario(path.join(scenariosDir, 'hello.json')), handlers);
    try {
      const created = await client.newSession({
        cwd: tempDir,
        systemPrompt: 'You are the coordinator.',
        meta: { claudeCode: { options: { plugins: [{ type: 'local', path: path.join(aiHome, 'claude-plugin') }] } } },
      });
      expect(created.sessionId).toBeTruthy();
      expect(Array.isArray(created.configOptions)).toBe(true);
      expect(created.modes).toBeTruthy();

      await client.setConfig(created.sessionId, 'model', 'opus');
      await client.setMode(created.sessionId, 'default');
      await client.loadSession(created.sessionId, tempDir);

      const res = await client.prompt(created.sessionId, 'Say hello');
      expect(res).toEqual({ stopReason: 'end_turn' });

      const textChunks = updates
        .filter((u) => isRecord(u.update) && u.update.sessionUpdate === 'agent_message_chunk')
        .map((u) => {
          const update = u.update as Record<string, unknown>;
          const content = update.content as Record<string, unknown>;
          return String(content.text);
        });
      expect(textChunks).toEqual(['Hello', ', ', 'world!']);
      expect(updates.every((u) => u.sessionId === created.sessionId)).toBe(true);

      const outMethods = raw
        .filter((r) => r.dir === 'out' && isRecord(r.message) && typeof r.message.method === 'string')
        .map((r) => (r.message as Record<string, unknown>).method);
      expect(outMethods).toContain('initialize');
      expect(outMethods).toContain('session/new');
      expect(outMethods).toContain('session/set_config_option');
      expect(outMethods).toContain('session/set_mode');
      expect(outMethods).toContain('session/load');
      expect(outMethods).toContain('session/prompt');

      const initMsg = raw.find(
        (r) => r.dir === 'out' && isRecord(r.message) && r.message.method === 'initialize',
      )?.message as Record<string, unknown>;
      expect(initMsg.params).toMatchObject({
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      });
    } finally {
      await client.close();
    }
  });

  it.each(['agy', 'codex'] as const)('%s calls onPermission and delivers the chosen option to the agent', async (backend) => {
    for (const choice of ['allow', 'deny'] as const) {
      const updates: unknown[] = [];
      const permissionReqs: unknown[] = [];
      const handlers: ClientHandlers = {
        onUpdate(_sessionId, update) {
          updates.push(update);
        },
        async onPermission(req) {
          permissionReqs.push(req);
          return { optionId: choice };
        },
        onRaw() {},
      };

      const client = await AcpClient.start(launchForScenario(path.join(scenariosDir, 'permission.json'), { ...sampleTeam, coordinator: { ...sampleTeam.coordinator, backend } }), handlers);
      try {
        const { sessionId } = await client.newSession({ cwd: tempDir });
        const res = await client.prompt(sessionId, 'Run echo recorded');
        expect(res).toEqual({ stopReason: 'end_turn' });
        expect(permissionReqs).toHaveLength(1);

        const req = permissionReqs[0] as Record<string, unknown>;
        expect(req.sessionId).toBe(sessionId);
        expect(Array.isArray(req.options)).toBe(true);
        const options = req.options as Array<Record<string, unknown>>;
        expect(options.map((o) => o.kind)).toEqual(['allow_once', 'reject_once']);

        const statuses = updates
          .filter((u): u is Record<string, unknown> => isRecord(u) && u.sessionUpdate === 'tool_call_update' && typeof u.status === 'string')
          .map((u) => u.status);
        if (choice === 'allow') {
          expect(statuses).toContain('completed');
        } else {
          expect(statuses).toContain('failed');
        }
      } finally {
        await client.close();
      }
    }
  });

  it('fires onExit with exit code and last stderr lines when agent crashes mid-turn', async () => {
    const updates: unknown[] = [];
    const handlers: ClientHandlers = {
      onUpdate(_sessionId, update) {
        updates.push(update);
      },
      async onPermission() {
        return { cancelled: true };
      },
      onRaw() {},
    };

    const client = await AcpClient.start(launchForScenario(path.join(scenariosDir, 'crash.json')), handlers);
    try {
      const exitPromise = new Promise<{ code: number | null; signal: string | null; stderrTail: string[] }>((resolve) => {
        client.onExit(resolve);
      });

      const { sessionId } = await client.newSession({ cwd: tempDir });
      await expect(client.prompt(sessionId, 'Trigger crash')).rejects.toThrow();

      const exitInfo = await exitPromise;
      expect(exitInfo.code).toBe(1);
      expect(exitInfo.signal).toBeNull();
      expect(exitInfo.stderrTail.length).toBeGreaterThan(0);
      expect(exitInfo.stderrTail.join('\n')).toContain('crash');
      expect(updates.length).toBeGreaterThan(0);
    } finally {
      await client.close();
    }
  });

  it('replays tools, impl-stage and subagent scenarios faithfully', async () => {
    const runScenario = async (fileName: string) => {
      const updates: Record<string, unknown>[] = [];
      const client = await AcpClient.start(launchForScenario(path.join(scenariosDir, fileName)), {
        onUpdate(_sessionId, update) {
          if (isRecord(update)) {
            updates.push(update);
          }
        },
        async onPermission() {
          return { cancelled: true };
        },
        onRaw() {},
      });
      try {
        const { sessionId } = await client.newSession({ cwd: tempDir });
        const res = await client.prompt(sessionId, 'Go');
        expect(res).toEqual({ stopReason: 'end_turn' });
        return updates;
      } finally {
        await client.close();
      }
    };

    const toolsUpdates = await runScenario('tools.json');
    const toolCalls = toolsUpdates.filter((u) => u.sessionUpdate === 'tool_call');
    expect(toolCalls.map((t) => t.kind)).toEqual(['read', 'read', 'execute']);

    const stageUpdates = await runScenario('impl-stage.json');
    const hasStageCmd = stageUpdates.some(
      (u) => isRecord(u.rawInput) && u.rawInput.command === 'impl run /tmp/p.md --pick opencode:mid:high',
    );
    const hasStageId = stageUpdates.some(
      (u) => typeof u.rawOutput === 'string' && u.rawOutput.includes('stage_id: st-20261126T100000-abcd'),
    );
    expect(hasStageCmd).toBe(true);
    expect(hasStageId).toBe(true);

    const subagentUpdates = await runScenario('subagent.json');
    const agentCall = subagentUpdates.find(
      (u) => u.sessionUpdate === 'tool_call' && isRecord(u._meta) && isRecord(u._meta.claudeCode) && u._meta.claudeCode.toolName === 'Agent',
    );
    expect(agentCall).toBeDefined();
    const agentResponse = subagentUpdates.find(
      (u) =>
        u.sessionUpdate === 'tool_call_update' &&
        isRecord(u._meta) &&
        isRecord(u._meta.claudeCode) &&
        isRecord(u._meta.claudeCode.toolResponse),
    );
    expect(agentResponse).toBeDefined();
    const toolResp = ((agentResponse?._meta as Record<string, unknown>).claudeCode as Record<string, unknown>)
      .toolResponse as Record<string, unknown>;
    expect(toolResp.agentType).toBe('ai-orchestrator:implementer');
    expect(toolResp.resolvedModel).toBe('claude-haiku-5-5');
    expect(toolResp.totalTokens).toBe(23227);
  });

  it.each(['agy', 'codex'] as const)('%s ignores unknown notifications like _auth/status_update and supports cancel', async (backend) => {
    const customScenarioPath = path.join(tempDir, 'unknown-and-cancel.json');
    await fs.writeFile(
      customScenarioPath,
      JSON.stringify({
        steps: [
          {
            notify: {
              method: '_auth/status_update',
              params: { authStatus: { kind: 'account', label: 'Claude Pro' } },
            },
          },
          {
            notify: {
              method: 'auth/status_update',
              params: { state: 'authenticated', accounts: [] },
            },
          },
          { expect: 'prompt' },
          {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Working...' },
            },
          },
          { waitMs: 5000 },
          { stop: 'end_turn' },
        ],
      }),
      'utf8',
    );

    const rawIn: unknown[] = [];
    let gotFirstChunk!: () => void;
    const firstChunkSeen = new Promise<void>((resolve) => {
      gotFirstChunk = resolve;
    });

    const client = await AcpClient.start(launchForScenario(customScenarioPath, { ...sampleTeam, coordinator: { ...sampleTeam.coordinator, backend } }), {
      onUpdate(_sessionId, update) {
        if (isRecord(update) && update.sessionUpdate === 'agent_message_chunk') {
          gotFirstChunk();
        }
      },
      async onPermission() {
        return { cancelled: true };
      },
      onRaw(dir, message) {
        if (dir === 'in') {
          rawIn.push(message);
        }
      },
    });

    try {
      const { sessionId } = await client.newSession({ cwd: tempDir });
      const promptPromise = client.prompt(sessionId, 'Start long task');
      await firstChunkSeen;
      await client.cancel(sessionId);
      const res = await promptPromise;
      expect(res).toEqual({ stopReason: 'cancelled' });

      const methods = rawIn
        .filter((m): m is Record<string, unknown> => isRecord(m) && typeof m.method === 'string')
        .map((m) => m.method);
      expect(methods).toContain('_auth/status_update');
      expect(methods).toContain('auth/status_update');
    } finally {
      await client.close();
    }
  });

  it('kills the whole adapter process group on close, including grandchildren', async () => {
    const pidFile = path.join(tempDir, 'grandchild.pid');
    const wrapper = path.join(tempDir, 'spawn-grandchild.mjs');
    const fakeAgentUrl = pathToFileURL(path.resolve(import.meta.dirname, '../fake-agent/fakeAgent.ts')).href;
    await fs.writeFile(
      wrapper,
      [
        "import { spawn } from 'node:child_process';",
        "import fs from 'node:fs';",
        "const sleeper = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });",
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(sleeper.pid));`,
        `await import(${JSON.stringify(fakeAgentUrl)});`,
      ].join('\n'),
    );
    const base = launchForScenario(path.join(scenariosDir, 'hello.json'));
    const client = await AcpClient.start(
      { ...base, args: adapterBootstrapArgs(wrapper, [path.join(scenariosDir, 'hello.json')]) },
      {
        onUpdate() {},
        async onPermission() {
          return { cancelled: true };
        },
        onRaw() {},
      },
    );
    let grandchild = 0;
    try {
      grandchild = await vi.waitFor(async () => Number(await fs.readFile(pidFile, 'utf8')));
      expect(isAlive(grandchild)).toBe(true);

      await client.close();

      await vi.waitFor(() => expect(isAlive(grandchild)).toBe(false), { timeout: 3_000 });
    } finally {
      if (grandchild > 0 && isAlive(grandchild)) {
        process.kill(grandchild, 'SIGKILL');
      }
    }
  });

  it('rejects start with a clear message and stops the agent when initialize is not answered in time', async () => {
    const scenarioPath = path.join(tempDir, 'hang-on-initialize.json');
    await fs.writeFile(scenarioPath, JSON.stringify({ hangOn: 'initialize', steps: [] }));
    let exited!: Promise<void>;
    const starting = AcpClient.start(
      launchForScenario(scenarioPath),
      {
        onUpdate() {},
        async onPermission() {
          return { cancelled: true };
        },
        onRaw() {},
      },
      {
        startupTimeoutMs: 1_500,
        onSpawn(client) {
          exited = new Promise((resolve) => client.onExit(() => resolve()));
        },
      },
    );

    await expect(starting).rejects.toThrow('The agent did not answer "initialize" within 1.5 seconds');
    await exited;
  }, 10_000);

  it('rejects start promptly when the agent binary does not exist', async () => {
    await expect(
      AcpClient.start(
        {
          command: path.join(tempDir, 'no-such-agent-binary'),
          args: [],
          env: { PATH: '/usr/bin:/bin' },
          cwd: tempDir,
        },
        {
          onUpdate() {},
          async onPermission() {
            return { cancelled: true };
          },
          onRaw() {},
        },
      ),
    ).rejects.toThrow();
  });
});
