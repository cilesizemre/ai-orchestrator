import fs from 'node:fs';
import path from 'node:path';
import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { QUIT_BUTTON } from '../../electron/quitConfirm.js';
import { webSocketProtocols } from '../../shared/wsAuth.js';
import { AUTH_TOKEN_STORAGE_KEY } from '../../web/state/serverAuth.js';
import { writeOpencodeQuotaStub } from './quotaStub.js';

export const MAIN_ENTRY = path.resolve(import.meta.dirname, '../../dist/electron/main.js');
export const AI_HOME = path.resolve(import.meta.dirname, '../../..');

const OUTER_KEYS = new Set(['ELECTRON_RUN_AS_NODE', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'AI_PROFILES_FILE']);
const OUTER_PREFIX = 'AI_ORCHESTRATOR_';

export interface E2eLaunch {
  env: Record<string, string>;
  args: string[];
  homeDir: string;
  stateRoot: string;
  userDataDir: string;
}

export interface E2eLaunchOptions {
  dataDir: string;
  mainEntry?: string | null;
}

export function e2eLaunch(root: string, opts: E2eLaunchOptions): E2eLaunch {
  const homeDir = path.join(root, 'e2e-home');
  const stateRoot = path.join(root, 'e2e-state');
  const userDataDir = path.join(root, 'e2e-user-data');
  for (const dir of [opts.dataDir, homeDir, stateRoot, userDataDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !OUTER_KEYS.has(key) && !key.startsWith(OUTER_PREFIX)) {
      env[key] = value;
    }
  }
  env.HOME = homeDir;
  env.AI_ORCHESTRATOR_HOME = AI_HOME;
  env.AI_ORCHESTRATOR_DATA_DIR = opts.dataDir;
  env.AI_ORCHESTRATOR_STATE_ROOT = stateRoot;
  env.AI_ORCHESTRATOR_OPENCODE_QUOTA_BIN = writeOpencodeQuotaStub(root);
  const entry = opts.mainEntry === undefined ? MAIN_ENTRY : opts.mainEntry;
  return {
    env,
    args: [...(entry ? [entry] : []), `--user-data-dir=${userDataDir}`],
    homeDir,
    stateRoot,
    userDataDir,
  };
}

export async function answerQuitDialog(app: ElectronApplication, response: number): Promise<void> {
  await app.evaluate(({ dialog }, answer) => {
    const calls: unknown[] = [];
    Object.assign(globalThis, { quitDialogCalls: calls });
    dialog.showMessageBox = (async (...args: unknown[]) => {
      calls.push(args.at(-1));
      return { response: answer, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
  }, response);
}

export async function launchE2eApp(launch: Pick<E2eLaunch, 'env' | 'args'> & { executablePath?: string }): Promise<ElectronApplication> {
  const app = await electron.launch(launch);
  await answerQuitDialog(app, QUIT_BUTTON);
  return app;
}

export async function appWebSocketProtocols(win: Page): Promise<string[]> {
  const token = await win.evaluate((key) => window.sessionStorage.getItem(key), AUTH_TOKEN_STORAGE_KEY);
  if (!token) {
    throw new Error('The app window has no access token in sessionStorage.');
  }
  return webSocketProtocols(token);
}
