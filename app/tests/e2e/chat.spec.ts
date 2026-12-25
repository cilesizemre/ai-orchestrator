import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { appWebSocketProtocols, e2eLaunch, launchE2eApp } from './appEnv.js';
import { writeQuotaStub } from './quotaStub.js';

test('renders chat stream, tool group, expanded tool row, composer send, and file mentions', async () => {
  const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-chat-e2e-')));
  const dataDir = path.join(tempRoot, 'data');
  const repoDir = path.join(tempRoot, 'repo');
  const rootsFile = path.join(tempRoot, 'roots');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo repo\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'package.json'), '{"name":"demo"}\n', 'utf8');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, shell: false });
  execFileSync('git', ['add', 'README.md', 'package.json'], { cwd: repoDir, shell: false });
  execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'],
    { cwd: repoDir, shell: false },
  );
  fs.writeFileSync(rootsFile, `${tempRoot}\n`, 'utf8');

  const scenarioPath = path.resolve(import.meta.dirname, '../fake-agent/scenarios/tools.json');

  const { env, args } = e2eLaunch(tempRoot, { dataDir });
  env.AI_ORCHESTRATOR_QUOTA_IMPL_BIN = writeQuotaStub(tempRoot);
  env.AI_ORCHESTRATOR_ROOTS_FILE = rootsFile;
  env.AI_ORCHESTRATOR_FAKE_AGENT = scenarioPath;

  const electronApp = await launchE2eApp({ args, env });

  try {
    const win = await electronApp.firstWindow();
    const errors: string[] = [];
    win.on('pageerror', (err) => errors.push(err.message));

    await expect(win.locator('[data-testid="connection-dot"]')).toHaveAttribute('data-state', 'connected');

    const sessionId = await win.evaluate(
      async ({ repoPath, protocols }) => {
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const ws = new WebSocket(`${protocol}//${window.location.host}/ws`, protocols);
        await new Promise<void>((resolve, reject) => {
          ws.addEventListener('open', () => resolve(), { once: true });
          ws.addEventListener('error', () => reject(new Error('WS failed to open')), { once: true });
        });

        const id = await new Promise<string>((resolve, reject) => {
          const timer = window.setTimeout(() => reject(new Error('Timed out waiting for session.create')), 10_000);
          ws.addEventListener('message', (event) => {
            const parsed = JSON.parse(String(event.data)) as {
              type: string;
              requestId?: string;
              message?: string;
              session?: { id: string };
            };
            if (parsed.type === 'command.error' && parsed.requestId === 'e2e-create-1') {
              window.clearTimeout(timer);
              reject(new Error(parsed.message ?? 'session.create failed'));
            }
            if (parsed.type === 'session.updated' && parsed.requestId === 'e2e-create-1' && parsed.session) {
              window.clearTimeout(timer);
              resolve(parsed.session.id);
            }
          });
          ws.send(
            JSON.stringify({
              type: 'session.create',
              requestId: 'e2e-create-1',
              repo: repoPath,
              choice: { kind: 'current' },
              team: {
                coordinator: { backend: 'agy', model: 'neon', effort: 'high' },
                implementers: [{ backend: 'opencode', maxEffort: 'high' }],
              },
              prompt: 'Inspect README and run echo',
            }),
          );
        });

        ws.close();
        return id;
      },
      { repoPath: repoDir, protocols: await appWebSocketProtocols(win) },
    );

    await win.evaluate((id) => {
      window.location.hash = `#/session/${id}`;
    }, sessionId);

    await expect(win.getByText('Read two files and ran echo recorded.')).toBeVisible();

    const toolGroupBtn = win.getByRole('button', { name: /Read 2 files/ });
    await expect(toolGroupBtn).toBeVisible();
    await toolGroupBtn.click();
    await expect(win.getByRole('button', { name: /Read README\.md/ })).toBeVisible();
    await expect(win.getByRole('button', { name: /Read package\.json/ })).toBeVisible();

    const bashRowBtn = win.getByRole('button', { name: /echo recorded/ });
    await expect(bashRowBtn).toBeVisible();
    await bashRowBtn.click();
    await expect(win.getByTestId('tool-output-toolu_fake_bash_1')).toContainText('recorded');

    const composer = win.getByRole('textbox');
    await expect(composer).toBeEnabled();
    await composer.fill('Check @READ');
    await expect(win.getByRole('option', { name: 'README.md' })).toBeVisible();
    await win.getByRole('option', { name: 'README.md' }).click();
    await composer.press('Enter');

    await expect(win.locator('main').getByText('Check @README.md')).toBeVisible();
    await expect(composer).toHaveValue('');
    expect(errors).toEqual([]);
  } finally {
    await electronApp.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
