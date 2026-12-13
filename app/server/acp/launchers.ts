import fs from 'node:fs';
import path from 'node:path';
import { applyImplementerRouteEnv } from '../../shared/catalog.js';
import { assertActiveTeam, type Checkout, type CoordinatorBackend, type Subscription, type Team } from '../../shared/types.js';
import { buildChildEnv } from '../subscriptions/childEnv.js';
import { codexChatGptEnv, resolveCodexAcpEntry, resolveCodexBinary } from './codexRuntime.js';

export interface LaunchSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
}

export interface BuildLaunchInput {
  team: Team;
  checkout: Checkout;
  aiHome: string;
  subscription: Subscription;
  homeDir: string;
  path: string;
  baseEnv: NodeJS.ProcessEnv;
  planPath?: string;
}

const ADAPTER_BOOTSTRAP =
  "delete process.env.ELECTRON_RUN_AS_NODE;import(require('node:url').pathToFileURL(process.argv[1]).href).catch((error)=>{console.error(error);process.exit(1);});";

export function adapterBootstrapArgs(entry: string, args: string[] = []): string[] {
  return ['-e', ADAPTER_BOOTSTRAP, entry, ...args];
}
const ASAR_SEGMENT = `${path.sep}app.asar${path.sep}`;
const UNPACKED_SEGMENT = `${path.sep}app.asar.unpacked${path.sep}`;

export function unpackAsarPath(filePath: string): string {
  const index = filePath.indexOf(ASAR_SEGMENT);
  if (index === -1) {
    return filePath;
  }
  return `${filePath.slice(0, index)}${UNPACKED_SEGMENT}${filePath.slice(index + ASAR_SEGMENT.length)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveCoordinatorModelId(aiHome: string, backend: CoordinatorBackend, model: string): string {
  try {
    const rawText = fs.readFileSync(path.join(aiHome, 'config', 'catalog.json'), 'utf8');
    const parsed: unknown = JSON.parse(rawText);
    if (!isRecord(parsed) || !isRecord(parsed.coordinators)) {
      return model;
    }
    const coord = parsed.coordinators[backend];
    if (!isRecord(coord) || !isRecord(coord.models)) {
      return model;
    }
    const entry = coord.models[model];
    if (isRecord(entry) && typeof entry.id === 'string' && entry.id) {
      return entry.id;
    }
  } catch {
  }
  return model;
}

function resolveFakeAgentEntry(): string {
  const candidates = [
    path.resolve(import.meta.dirname, '..', '..', 'tests', 'fake-agent', 'fakeAgent.ts'),
    path.resolve(import.meta.dirname, '..', '..', '..', 'tests', 'fake-agent', 'fakeAgent.ts'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error('Fake agent script not found');
}

export function buildLaunch(input: BuildLaunchInput): LaunchSpec {
  assertActiveTeam(input.team);
  if (input.subscription.backend !== input.team.coordinator.backend) {
    throw new Error('The selected subscription does not match the coordinator backend.');
  }
  const env = buildChildEnv(input.baseEnv, input.subscription, { path: input.path, homeDir: input.homeDir });
  env.PATH = [path.join(input.aiHome, 'bin'), ...env.PATH!.split(path.delimiter)]
    .filter((entry, index, all) => entry && all.indexOf(entry) === index).join(path.delimiter);
  delete env.AI_PLAN_FILE;
  delete env.AI_ORCHESTRATOR_DATA_DIR;
  if (input.baseEnv.AI_ORCHESTRATOR_DATA_DIR) {
    env.AI_ORCHESTRATOR_DATA_DIR = input.baseEnv.AI_ORCHESTRATOR_DATA_DIR;
  }
  if (input.planPath) {
    env.AI_PLAN_FILE = input.planPath;
  }

  const { coordinator, implementers } = input.team;
  const modelId = resolveCoordinatorModelId(input.aiHome, coordinator.backend, coordinator.model);
  env.AI_COORDINATOR = coordinator.backend;
  env.AI_COORDINATOR_MODEL = coordinator.backend === 'codex' ? modelId : `${modelId}-${coordinator.effort}`;
  env.AI_COORDINATOR_EFFORT = coordinator.effort;
  delete env.AI_COORDINATOR_SUBSCRIPTION_ID;
  if (coordinator.subscriptionId !== undefined) {
    env.AI_COORDINATOR_SUBSCRIPTION_ID = coordinator.subscriptionId;
  }
  applyImplementerRouteEnv(env, implementers);

  const fakeScenario = input.baseEnv.AI_ORCHESTRATOR_FAKE_AGENT;
  if (fakeScenario) {
    env.ELECTRON_RUN_AS_NODE = '1';
    return {
      command: process.execPath,
      args: adapterBootstrapArgs(resolveFakeAgentEntry(), [fakeScenario]),
      env,
      cwd: input.checkout.path,
    };
  }

  if (implementers.some((implementer) => implementer.backend === 'codex')) {
    env.CODEX_BIN = resolveCodexBinary();
  }

  if (coordinator.backend === 'codex') {
    const codexEnv = codexChatGptEnv(env);
    const binary = resolveCodexBinary();
    codexEnv.CODEX_PATH = binary;
    codexEnv.CODEX_BIN = binary;
    const config = JSON.parse(codexEnv.CODEX_CONFIG!) as Record<string, unknown>;
    const selectedEnvKeys = new Set(Object.keys(input.subscription.env));
    const managedKeys = new Set(['CODEX_CONFIG', 'MODEL_PROVIDER', 'INITIAL_AGENT_MODE', 'ELECTRON_RUN_AS_NODE']);
    const shellEnv = Object.fromEntries(Object.entries(codexEnv).filter(([key]) =>
      !managedKeys.has(key) && (key.startsWith('AI_') || ['HOME', 'PATH', 'CODEX_BIN', 'CODEX_HOME'].includes(key) || selectedEnvKeys.has(key)),
    ));
    config.shell_environment_policy = { inherit: 'core', set: shellEnv };
    codexEnv.CODEX_CONFIG = JSON.stringify(config);
    codexEnv.INITIAL_AGENT_MODE = 'read-only';
    codexEnv.ELECTRON_RUN_AS_NODE = '1';
    return { command: process.execPath, args: adapterBootstrapArgs(resolveCodexAcpEntry()), env: codexEnv, cwd: input.checkout.path };
  }

  delete env.ELECTRON_RUN_AS_NODE;
  return {
    command: 'agy',
    args: ['acp'],
    env,
    cwd: input.checkout.path,
  };
}
