import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);

function unpack(filePath: string): string {
  return filePath.replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
}

export function resolveCodexAcpEntry(): string {
  return unpack(require.resolve('@agentclientprotocol/codex-acp'));
}

/** Use the adapter's compatible native binary, including when Electron has no Node on PATH. */
export function resolveCodexBinary(): string {
  const triples: Record<string, string> = {
    'darwin-arm64': 'aarch64-apple-darwin',
    'darwin-x64': 'x86_64-apple-darwin',
    'linux-arm64': 'aarch64-unknown-linux-musl',
    'linux-x64': 'x86_64-unknown-linux-musl',
    'win32-arm64': 'aarch64-pc-windows-msvc',
    'win32-x64': 'x86_64-pc-windows-msvc',
  };
  const platform = `${process.platform}-${process.arch}`;
  const triple = triples[platform];
  if (!triple) throw new Error(`Codex does not support ${platform}`);
  const adapterRequire = createRequire(require.resolve('@agentclientprotocol/codex-acp'));
  const packageJson = adapterRequire.resolve(`@openai/codex-${platform}/package.json`);
  return unpack(path.join(path.dirname(packageJson), 'vendor', triple, 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex'));
}

/** Keep managed ChatGPT credentials with Codex; never copy tokens or inherit API billing. */
export function codexChatGptEnv(baseEnv: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined) env[key] = value;
  }
  for (const key of ['CODEX_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_API_BASE', 'DEFAULT_AUTH_REQUEST', 'CODEX_CONFIG', 'CODEX_PATH', 'MODEL_PROVIDER']) {
    delete env[key];
  }
  env.MODEL_PROVIDER = 'openai';
  env.CODEX_CONFIG = JSON.stringify({
    forced_login_method: 'chatgpt',
    model_provider: 'openai',
  });
  return env;
}
