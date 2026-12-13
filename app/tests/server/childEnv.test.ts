import { describe, expect, it } from 'vitest';
import { buildChildEnv, expandHome } from '../../server/subscriptions/childEnv.js';
import type { Subscription } from '../../shared/types.js';

const HOME = '/Users/tester';

function subscription(overrides: Partial<Subscription> = {}): Subscription {
  return {
    id: 'claude',
    name: 'Claude',
    backend: 'claude',
    enabled: true,
    isDefault: true,
    configDir: null,
    preLaunchCommand: null,
    env: {},
    models: null,
    showQuota: true,
    ...overrides,
  };
}

const outerClaudeCodeEnv: NodeJS.ProcessEnv = {
  HOME,
  PATH: '/outer/bin',
  CLAUDECODE: '1',
  CLAUDE_CODE_ENTRYPOINT: 'cli',
  CLAUDE_CONFIG_DIR: '/outer',
  KEEP_ME: 'yes',
  UNDEFINED_VALUE: undefined,
};

describe('buildChildEnv', () => {
  it('drops the retired OAuth token from ambient and selected subscription environments', () => {
    const env = buildChildEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'old-inherited-token' }, subscription({
      backend: 'codex',
      env: { CLAUDE_CODE_OAUTH_TOKEN: 'old-selected-token', UNRELATED_FLAG: 'kept' },
    }), { homeDir: HOME, path: '/usr/bin' });

    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(env.UNRELATED_FLAG).toBe('kept');
  });

  it('drops the outer Claude Code env when the subscription has no config folder', () => {
    const env = buildChildEnv(outerClaudeCodeEnv, subscription(), { path: '/usr/bin', homeDir: HOME });

    expect(env).not.toHaveProperty('CLAUDECODE');
    expect(env).not.toHaveProperty('CLAUDE_CODE_ENTRYPOINT');
    expect(env).not.toHaveProperty('CLAUDE_CONFIG_DIR');
    expect(env).not.toHaveProperty('UNDEFINED_VALUE');
    expect(env.KEEP_ME).toBe('yes');
    expect(env.HOME).toBe(HOME);
  });

  it('overlays the subscription env after the scrub', () => {
    const env = buildChildEnv(
      outerClaudeCodeEnv,
      subscription({ env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1', KEEP_ME: 'override' } }),
      { path: '/usr/bin', homeDir: HOME },
    );

    expect(env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE).toBe('1');
    expect(env.KEEP_ME).toBe('override');
    expect(env).not.toHaveProperty('CLAUDE_CODE_ENTRYPOINT');
  });

  it('never gives an agy subscription CLAUDE_CONFIG_DIR', () => {
    const env = buildChildEnv(
      outerClaudeCodeEnv,
      subscription({ id: 'agy', backend: 'agy', configDir: '~/.claude-work' }),
      { path: '/usr/bin', homeDir: HOME },
    );

    expect(env).not.toHaveProperty('CLAUDE_CONFIG_DIR');
  });

  it('drops provider and billing secrets unless the subscription sets them', () => {
    const secrets = {
      ANTHROPIC_API_KEY: 'a',
      ANTHROPIC_AUTH_TOKEN: 'b',
      ANTHROPIC_BASE_URL: 'c',
      CLAUDE_CODE_OAUTH_TOKEN: 'd',
      OPENAI_API_KEY: 'e',
      OPENAI_BASE_URL: 'f',
      OPENAI_ORG_ID: 'g',
      OPENAI_PROJECT_ID: 'h',
      CODEX_API_KEY: 'i',
      GEMINI_API_KEY: 'j',
      GOOGLE_API_KEY: 'k',
      GOOGLE_GENAI_API_KEY: 'l',
      DEEPSEEK_API_KEY: 'm',
      OPENCODE_API_KEY: 'n',
    };
    const env = buildChildEnv({ ...outerClaudeCodeEnv, ...secrets }, subscription({ env: { DEEPSEEK_API_KEY: 'from-sub' } }), {
      path: '/usr/bin',
      homeDir: HOME,
    });

    for (const key of Object.keys(secrets).filter((name) => name !== 'DEEPSEEK_API_KEY')) {
      expect(env).not.toHaveProperty(key);
    }
    expect(env.DEEPSEEK_API_KEY).toBe('from-sub');
    expect(env.KEEP_ME).toBe('yes');
  });

  it('takes PATH from opts', () => {
    const env = buildChildEnv(outerClaudeCodeEnv, subscription(), { path: '/login/bin:/usr/bin', homeDir: HOME });

    expect(env.PATH).toBe('/login/bin:/usr/bin');
  });
});

describe('expandHome', () => {
  it('expands a leading ~/ and keeps absolute paths', () => {
    expect(expandHome('~/.claude-work', HOME)).toBe('/Users/tester/.claude-work');
    expect(expandHome('/opt/claude', HOME)).toBe('/opt/claude');
  });
});
