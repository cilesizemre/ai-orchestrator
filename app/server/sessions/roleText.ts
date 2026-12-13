import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { IMPLEMENTER_ROUTES_ENV } from '../../shared/implementerRoutes.js';
import type { Subscription, Team } from '../../shared/types.js';
import { buildLaunch } from '../acp/launchers.js';
import { loginPath } from '../env/loginPath.js';

export interface RoleTextOptions {
  path?: string;
  baseEnv?: NodeJS.ProcessEnv;
}

const ROLE_TEXT_TIMEOUT_MS = 10_000;

export async function roleText(
  team: Team,
  subscription: Subscription,
  aiHome: string,
  opts?: RoleTextOptions,
): Promise<string> {
  const resolvedPath = opts?.path ?? (await loginPath());
  const baseEnv: NodeJS.ProcessEnv = { ...(opts?.baseEnv ?? process.env) };
  delete baseEnv.AI_ORCHESTRATOR_FAKE_AGENT;

  const launch = buildLaunch({
    team,
    checkout: { kind: 'current', path: aiHome, branch: '' },
    aiHome,
    subscription,
    homeDir: baseEnv.HOME || os.homedir(),
    path: resolvedPath,
    baseEnv,
  });

  const implBin = path.join(aiHome, 'bin', 'impl');
  const env = {
    PATH: launch.env.PATH,
    AI_COORDINATOR: launch.env.AI_COORDINATOR,
    AI_COORDINATOR_SUBSCRIPTION_ID: launch.env.AI_COORDINATOR_SUBSCRIPTION_ID,
    AI_COORDINATOR_MODEL: launch.env.AI_COORDINATOR_MODEL,
    AI_COORDINATOR_EFFORT: launch.env.AI_COORDINATOR_EFFORT,
    AI_IMPL_CHAIN: launch.env.AI_IMPL_CHAIN,
    AI_IMPL_LIMITS: launch.env.AI_IMPL_LIMITS,
    [IMPLEMENTER_ROUTES_ENV]: launch.env[IMPLEMENTER_ROUTES_ENV],
  };

  return new Promise<string>((resolve, reject) => {
    const child = execFile(
      implBin,
      ['mode-text'],
      {
        env,
        shell: false,
        timeout: ROLE_TEXT_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = stderr.trim();
          reject(new Error(detail ? `impl mode-text failed: ${detail}` : `impl mode-text failed: ${err.message}`));
          return;
        }
        resolve(stdout);
      },
    );
    child.stdin?.end();
  });
}
