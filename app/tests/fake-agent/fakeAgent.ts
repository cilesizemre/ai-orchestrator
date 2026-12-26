import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  agent,
  ndJsonStream,
  PROTOCOL_VERSION,
  type AgentContext,
  type PermissionOption,
  type SessionConfigOption,
  type SessionModeState,
  type SessionUpdate,
  type StopReason,
  type ToolCallUpdate,
} from '@agentclientprotocol/sdk';

interface PermissionStepPayload {
  toolCall: ToolCallUpdate;
  options: PermissionOption[];
}

interface CrashStepPayload {
  code?: number;
  stderr?: string[];
}

interface NotifyStepPayload {
  method: string;
  params?: unknown;
}

interface ImplRunStepPayload {
  toolCallId: string;
  promptFile: string;
  picks: string[];
}

interface ScenarioStep {
  expect?: 'prompt';
  update?: SessionUpdate;
  notify?: NotifyStepPayload;
  permission?: PermissionStepPayload;
  implRun?: ImplRunStepPayload;
  then?: Record<string, ScenarioStep | ScenarioStep[]>;
  waitMs?: number;
  crash?: CrashStepPayload;
  stop?: StopReason;
}

interface ScenarioFile {
  loadDelayMs?: number;
  hangOn?: 'initialize' | 'session/new' | 'session/load';
  steps: ScenarioStep[];
}

interface SessionState {
  id: string;
  modes: SessionModeState;
  configOptions: SessionConfigOption[];
  cursor: number;
  activeCancel: AbortController | null;
}

console.log = console.error;
console.info = console.error;
console.warn = console.error;
console.debug = console.error;

const scenarioPath = process.argv[2];
if (!scenarioPath) {
  process.stderr.write('fakeAgent: missing scenario path argument\n');
  process.exit(2);
}

const scenarioText = await fs.readFile(scenarioPath, 'utf8');
const scenario = JSON.parse(scenarioText) as ScenarioFile;
const steps = Array.isArray(scenario.steps) ? scenario.steps : [];
const execFileAsync = promisify(execFile);

function defaultModes(): SessionModeState {
  if (process.env.AI_COORDINATOR === 'codex') {
    return { currentModeId: 'read-only', availableModes: [
      { id: 'agent', name: 'Auto review' },
      { id: 'workspace-write', name: 'Workspace access' },
      { id: 'read-only', name: 'Read-only' },
    ] };
  }
  if (process.env.AI_COORDINATOR === 'claude') {
    return {
      currentModeId: 'default',
      availableModes: [
        { id: 'default', name: 'Manual', description: 'Always ask before making changes' },
        { id: 'acceptEdits', name: 'Accept edits', description: 'Automatically accept all file edits' },
        { id: 'plan', name: 'Plan', description: 'Create a plan before making changes' },
        { id: 'auto', name: 'Auto', description: 'Claude handles permission decisions' },
        { id: 'bypassPermissions', name: 'Bypass permissions', description: 'Accepts all permissions' },
      ],
    };
  }
  return {
    currentModeId: 'default',
    availableModes: [
      { id: 'default', name: 'Default', description: 'Ask before edits and commands, per your permission settings.' },
      { id: 'accept-edits', name: 'Accept edits', description: 'Approve file edits in the workspace without asking.' },
      { id: 'auto', name: 'Auto', description: 'Approve edits and safe commands; ask before irreversible actions.' },
      { id: 'plan', name: 'Plan', description: 'Plan carefully before executing a task.' },
    ],
  };
}

function defaultConfigOptions(): SessionConfigOption[] {
  if (process.env.AI_COORDINATOR === 'codex') {
    return [
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gpt-6.2-sol', options: [
        { value: 'gpt-6.2-sol', name: 'GPT 6.2 Sol' }, { value: 'gpt-6.2-astra', name: 'GPT 6.2 Astra' },
      ] },
      { id: 'reasoning_effort', name: 'Reasoning effort', category: 'thought_level', type: 'select', currentValue: 'medium', options: [
        ...['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map(value => ({ value, name: value })),
      ] },
    ];
  }
  return [
    {
      id: 'model',
      name: 'Model',
      description: 'AI model to use',
      category: 'model',
      type: 'select',
      currentValue: 'opus',
      options: [
        { value: 'opus', name: 'Opus 5.5' },
        { value: 'haiku', name: 'Haiku 5.5' },
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      ],
    },
    {
      id: process.env.AI_COORDINATOR === 'agy' ? 'thought_level' : 'effort',
      name: 'Effort',
      description: 'Available effort levels for this model',
      category: 'thought_level',
      type: 'select',
      currentValue: 'high',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Xhigh' },
        { value: 'max', name: 'Max' },
      ],
    },
  ];
}

function nodeToWebWritable(nodeStream: NodeJS.WriteStream): WritableStream<Uint8Array> {
  return new WritableStream<Uint8Array>({
    write(chunk) {
      return new Promise((resolve, reject) => {
        nodeStream.write(chunk, (err) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
      });
    },
  });
}

function nodeToWebReadable(nodeStream: NodeJS.ReadStream): ReadableStream<Uint8Array> {
  let closed = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      nodeStream.on('data', (chunk: Buffer | string) => {
        if (closed) {
          return;
        }
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        controller.enqueue(new Uint8Array(bytes));
      });
      nodeStream.on('end', () => {
        if (closed) {
          return;
        }
        closed = true;
        controller.close();
      });
      nodeStream.on('error', (err) => {
        if (closed) {
          return;
        }
        closed = true;
        controller.error(err);
      });
    },
    cancel() {
      closed = true;
    },
  });
}

function waitWithSignal(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function runStepList(
  list: ScenarioStep[],
  sessionId: string,
  client: AgentContext,
  signal: AbortSignal,
): Promise<StopReason | null> {
  for (const step of list) {
    if (signal.aborted) {
      return 'cancelled';
    }
    const stop = await executeStep(step, sessionId, client, signal);
    if (stop !== null) {
      return stop;
    }
  }
  return null;
}

async function executeStep(
  step: ScenarioStep,
  sessionId: string,
  client: AgentContext,
  signal: AbortSignal,
): Promise<StopReason | null> {
  if (signal.aborted) {
    return 'cancelled';
  }
  if (step.notify) {
    await client.notify(step.notify.method, step.notify.params);
    return null;
  }
  if (step.update) {
    await client.notify('session/update', { sessionId, update: step.update });
    return null;
  }
  if (step.implRun) {
    const { toolCallId, promptFile, picks } = step.implRun;
    const root = process.env.AI_ORCHESTRATOR_HOME;
    if (!root || !path.isAbsolute(root) || !path.isAbsolute(promptFile) || !picks.length) {
      throw new Error('fakeAgent: impl run requires a CLI home, absolute prompt path, and picks');
    }
    const args = ['run', promptFile, ...picks.flatMap((pick) => ['--pick', pick])];
    const command = ['impl', ...args.map((arg) => JSON.stringify(arg))].join(' ');
    await client.notify('session/update', { sessionId, update: {
      sessionUpdate: 'tool_call', toolCallId, title: 'Run implementers', kind: 'execute', status: 'in_progress',
      rawInput: { command },
    } });
    const result = await execFileAsync(path.join(root, 'bin', 'impl'), args, {
      timeout: 20_000, signal, shell: false,
    }).then(
      ({ stdout, stderr }) => ({ success: true, output: { stdout, stderr } }),
      (error: { stdout?: string; stderr?: string }) => ({
        success: false, output: { stdout: error.stdout ?? '', stderr: error.stderr ?? '' },
      }),
    );
    if (signal.aborted) return 'cancelled';
    await client.notify('session/update', { sessionId, update: {
      sessionUpdate: 'tool_call_update', toolCallId, status: result.success ? 'completed' : 'failed',
      rawOutput: result.output,
    } });
    return null;
  }
  if (step.permission) {
    const res = await client.request('session/request_permission', {
      sessionId,
      toolCall: step.permission.toolCall,
      options: step.permission.options,
    });
    if (step.then) {
      const branchKey = res.outcome.outcome === 'selected' ? res.outcome.optionId : 'cancelled';
      const branch =
        step.then[branchKey] ??
        (res.outcome.outcome === 'selected' ? step.then.selected : undefined) ??
        step.then.default;
      if (branch) {
        const branchSteps = Array.isArray(branch) ? branch : [branch];
        const nestedStop = await runStepList(branchSteps, sessionId, client, signal);
        if (nestedStop !== null) {
          return nestedStop;
        }
      }
    }
    return null;
  }
  if (typeof step.waitMs === 'number') {
    const completed = await waitWithSignal(step.waitMs, signal);
    return completed ? null : 'cancelled';
  }
  if (step.crash) {
    const lines = step.crash.stderr ?? ['fatal: simulated agent crash'];
    await new Promise<void>((resolve) => {
      process.stderr.write(`${lines.join('\n')}\n`, () => resolve());
    });
    process.exit(step.crash.code ?? 1);
  }
  if (step.stop) {
    return step.stop;
  }
  return null;
}

async function hangIfAsked(method: ScenarioFile['hangOn']): Promise<void> {
  if (scenario.hangOn === method) {
    await new Promise<never>(() => {});
  }
}

const sessions = new Map<string, SessionState>();
let nextSessionNumber = 1;

function createSessionState(id: string): SessionState {
  const state: SessionState = {
    id,
    modes: defaultModes(),
    configOptions: defaultConfigOptions(),
    cursor: 0,
    activeCancel: null,
  };
  sessions.set(id, state);
  return state;
}

const acpApp = agent()
  .onRequest('initialize', async () => {
    await hangIfAsked('initialize');
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, embeddedContext: true },
        sessionCapabilities: {
          systemPrompt: { mode: { override: {} } },
          close: {},
          resume: {},
          list: {},
        },
      },
      agentInfo: {
        name: 'fake-acp-agent',
        title: 'Fake ACP Agent',
        version: '1.0.0',
      },
      authMethods: [],
    };
  })
  .onRequest('session/new', async ({ client }) => {
    await hangIfAsked('session/new');
    const id = `fake-session-${nextSessionNumber++}`;
    const state = createSessionState(id);
    const dummySignal = new AbortController().signal;
    while (state.cursor < steps.length) {
      const step = steps[state.cursor];
      if (!step || step.expect === 'prompt') {
        break;
      }
      state.cursor += 1;
      await executeStep(step, id, client, dummySignal);
    }
    return {
      sessionId: id,
      modes: state.modes,
      configOptions: state.configOptions,
    };
  })
  .onRequest('session/load', async ({ params, client }) => {
    await hangIfAsked('session/load');
    if (typeof scenario.loadDelayMs === 'number' && scenario.loadDelayMs > 0) {
      await waitWithSignal(scenario.loadDelayMs, new AbortController().signal);
    }
    const existing = sessions.get(params.sessionId);
    const state = existing ?? createSessionState(params.sessionId);
    if (!existing) {
      const dummySignal = new AbortController().signal;
      while (state.cursor < steps.length) {
        const step = steps[state.cursor];
        if (!step || step.expect === 'prompt') {
          break;
        }
        state.cursor += 1;
        await executeStep(step, state.id, client, dummySignal);
      }
    }
    return {
      modes: state.modes,
      configOptions: state.configOptions,
    };
  })
  .onRequest('session/set_config_option', ({ params }) => {
    const state = sessions.get(params.sessionId) ?? createSessionState(params.sessionId);
    if (process.env.AI_COORDINATOR === 'codex') {
      const option = state.configOptions.find(option => option.id === params.configId);
      if (!option || option.type !== 'select' || !option.options.some(value => 'value' in value && value.value === params.value)) throw new Error('Unsupported Codex config option/value');
    }
    for (const option of state.configOptions) {
      if (option.id === params.configId && option.type === 'select' && typeof params.value === 'string') {
        option.currentValue = params.value;
      }
    }
    return { configOptions: state.configOptions };
  })
  .onRequest('session/set_mode', ({ params }) => {
    const state = sessions.get(params.sessionId) ?? createSessionState(params.sessionId);
    if (process.env.AI_COORDINATOR === 'codex' && !state.modes.availableModes.some(mode => mode.id === params.modeId)) throw new Error('Unsupported Codex mode');
    state.modes.currentModeId = params.modeId;
    return {};
  })
  .onRequest('session/prompt', async ({ params, client }) => {
    const logPath = process.env.AI_ORCHESTRATOR_FAKE_AGENT_LOG;
    if (logPath) {
      await fs.appendFile(logPath, `${JSON.stringify({ sessionId: params.sessionId, prompt: params.prompt })}\n`, 'utf8');
    }
    const state = sessions.get(params.sessionId) ?? createSessionState(params.sessionId);
    const controller = new AbortController();
    state.activeCancel = controller;

    try {
      while (state.cursor < steps.length && steps[state.cursor]?.expect === 'prompt') {
        state.cursor += 1;
      }

      while (state.cursor < steps.length) {
        const step = steps[state.cursor];
        if (!step || step.expect === 'prompt') {
          break;
        }
        state.cursor += 1;
        const stop = await executeStep(step, state.id, client, controller.signal);
        if (stop !== null) {
          return { stopReason: stop };
        }
      }

      return { stopReason: controller.signal.aborted ? 'cancelled' : 'end_turn' };
    } finally {
      if (state.activeCancel === controller) {
        state.activeCancel = null;
      }
    }
  })
  .onNotification('session/cancel', ({ params }) => {
    const state = sessions.get(params.sessionId);
    state?.activeCancel?.abort();
  });

const stream = ndJsonStream(nodeToWebWritable(process.stdout), nodeToWebReadable(process.stdin));
const connection = acpApp.connect(stream);

void connection.closed.then(() => {
  process.exit(0);
});

process.stdin.resume();
