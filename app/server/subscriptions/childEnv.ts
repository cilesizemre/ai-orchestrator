import path from 'node:path';
import type { Subscription } from '../../shared/types.js';

const OUTER_CLAUDE_KEYS = new Set(['CLAUDECODE', 'CLAUDE_CONFIG_DIR']);
const OUTER_CLAUDE_PREFIX = 'CLAUDE_CODE_';
const PROVIDER_SECRET_KEYS = new Set([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_ORG_ID',
  'OPENAI_PROJECT_ID',
  'CODEX_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENAI_API_KEY',
  'DEEPSEEK_API_KEY',
  'OPENCODE_API_KEY',
]);

export interface ChildEnvOptions {
  path: string;
  homeDir: string;
}

export function expandHome(p: string, homeDir: string): string {
  if (p === '~') {
    return homeDir;
  }
  return p.startsWith('~/') ? path.join(homeDir, p.slice(2)) : p;
}

function isDroppedKey(key: string): boolean {
  return OUTER_CLAUDE_KEYS.has(key) || key.startsWith(OUTER_CLAUDE_PREFIX) || PROVIDER_SECRET_KEYS.has(key);
}

function definedEnv(baseEnv: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && !isDroppedKey(key)) {
      env[key] = value;
    }
  }
  return env;
}

export function buildChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  sub: Subscription,
  opts: ChildEnvOptions,
): Record<string, string> {
  const env = definedEnv(baseEnv);
  env.PATH = opts.path;
  const selectedEnv = { ...env, ...sub.env };
  delete selectedEnv.CLAUDE_CODE_OAUTH_TOKEN;
  if (sub.backend === 'codex') {
    selectedEnv.CODEX_HOME = expandHome(sub.env.CODEX_HOME ?? '~/.codex', opts.homeDir);
  }
  return selectedEnv;
}
