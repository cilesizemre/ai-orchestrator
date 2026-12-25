import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { CANCEL_BUTTON, QUIT_BUTTON } from '../../electron/quitConfirm.js';
import { answerQuitDialog, appWebSocketProtocols, e2eLaunch, launchE2eApp } from './appEnv.js';
import { writeQuotaStub } from './quotaStub.js';

async function createSessionOverWs(win: Page, repoPath: string, requestId: string, prompt: string): Promise<string> {
  return win.evaluate(
    async ({ repoPath: repo, reqId, text, protocols }) => {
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
          if (parsed.type === 'command.error' && parsed.requestId === reqId) {
            window.clearTimeout(timer);
            reject(new Error(parsed.message ?? 'session.create failed'));
          }
          if (parsed.type === 'session.updated' && parsed.requestId === reqId && parsed.session) {
            window.clearTimeout(timer);
            resolve(parsed.session.id);
          }
        });
        ws.send(
          JSON.stringify({
            type: 'session.create',
            requestId: reqId,
            repo,
            choice: { kind: 'current' },
            team: {
              coordinator: { backend: 'agy', model: 'neon', effort: 'high' },
              implementers: [{ backend: 'opencode', maxEffort: 'high' }],
            },
            prompt: text,
          }),
        );
      });

      ws.close();
      return id;
    },
    { repoPath, reqId: requestId, text: prompt, protocols: await appWebSocketProtocols(win) },
  );
}

test('answers permission prompt, remembers rule with Always allow, auto-allows next request, and manages rules in settings', async () => {
  const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-perm-e2e-')));
  const dataDir = path.join(tempRoot, 'data');
  const repoDir = path.join(tempRoot, 'repo');
  const rootsFile = path.join(tempRoot, 'roots');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo repo\n', 'utf8');
  const branch = 'feature/approval-keyboard-focus-and-responsive-session-header';
  execFileSync('git', ['init', '-b', branch], { cwd: repoDir, shell: false });
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, shell: false });
  execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'],
    { cwd: repoDir, shell: false },
  );
  fs.writeFileSync(rootsFile, `${tempRoot}\n`, 'utf8');

  const scenarioPath = path.resolve(import.meta.dirname, '../fake-agent/scenarios/permission.json');

  const { env, args } = e2eLaunch(tempRoot, { dataDir });
  env.AI_ORCHESTRATOR_QUOTA_IMPL_BIN = writeQuotaStub(tempRoot);
  env.AI_ORCHESTRATOR_ROOTS_FILE = rootsFile;
  env.AI_ORCHESTRATOR_FAKE_AGENT = scenarioPath;

  const electronApp = await launchE2eApp({ args, env });

  try {
    const win = await electronApp.firstWindow();
    const browserWindow = await electronApp.browserWindow(win);
    await browserWindow.evaluate((window) => window.setSize(1280, 800));
    const errors: string[] = [];
    win.on('pageerror', (err) => errors.push(err.message));

    await expect(win.locator('[data-testid="connection-dot"]')).toHaveAttribute('data-state', 'connected');

    const title = 'Run echo recorded once to verify the pending approval focus';
    const session1 = await createSessionOverWs(win, repoDir, 'e2e-perm-1', title);
    await win.evaluate((id) => {
      window.location.hash = `#/session/${id}`;
    }, session1);

    const allowBtn = win.getByRole('button', { name: 'Allow', exact: true });
    await expect(allowBtn).toBeVisible();
    await expect(win.getByRole('button', { name: 'Always allow: echo recorded', exact: true })).toBeVisible();
    await expect(win.getByRole('button', { name: /always|remember/i })).toHaveCount(1);

    const header = win.locator('main header');
    for (const width of [1280, 900]) {
      await browserWindow.evaluate((window, width) => window.setSize(width, 800), width);
      await expect.poll(() => win.evaluate(() => window.innerWidth)).toBe(width);
      const titleElement = header.getByTestId('session-title');
      await expect(titleElement).toBeVisible();
      await expect(titleElement).toHaveAttribute('title', title);
      const checkout = header.getByTestId('session-checkout');
      await expect(checkout).toBeVisible();
      await expect(checkout).toHaveAttribute('title', branch);
      await expect(header.getByRole('img', { name: 'Implementer chain: OpenCode' })).toBeVisible();
      const overflow = await header.evaluate((element) => element.scrollWidth > element.clientWidth);
      expect(overflow).toBe(false);
    }

    const coordinatorDetails = header.locator('summary');
    await coordinatorDetails.press('Enter');
    await expect(header.locator('dl')).toContainText('BackendAgySubscription');
    await expect(header.locator('dl')).toContainText('ModelneonEfforthigh');
    await expect(header.locator('dl')).toBeVisible();
    await win.keyboard.press('Escape');
    await expect(coordinatorDetails).toBeFocused();
    await expect(header.locator('dl')).toBeHidden();

    await browserWindow.evaluate((window) => window.setSize(1280, 800));
    const jump = win.getByRole('button', { name: 'Jump to approval →' });
    await jump.press('Enter');
    await expect(allowBtn).toBeFocused();
    await expect(allowBtn).toHaveCSS('outline-style', 'solid');
    await win.keyboard.press('Enter');

    await expect(win.getByText('Command ran and printed recorded.')).toBeVisible();
    await expect(win.getByRole('textbox')).toBeEnabled();

    const denySessionId = await createSessionOverWs(win, repoDir, 'e2e-perm-deny', 'Deny echo recorded');
    await win.evaluate((id) => {
      window.location.hash = `#/session/${id}`;
    }, denySessionId);
    await expect(allowBtn).toBeVisible();
    await jump.press('Space');
    await expect(allowBtn).toBeFocused();
    await win.keyboard.press('Escape');
    await expect(win.getByText('Command was denied.')).toBeVisible();
    await expect(win.getByText('Stopped by you')).toHaveCount(0);

    const session2 = await createSessionOverWs(win, repoDir, 'e2e-perm-2', 'Run echo recorded always');
    await win.evaluate((id) => {
      window.location.hash = `#/session/${id}`;
    }, session2);

    const alwaysBtn = win.getByRole('button', { name: 'Always allow: echo recorded', exact: true });
    await expect(alwaysBtn).toBeVisible();
    await alwaysBtn.click();

    await expect(win.getByText('Command ran and printed recorded.')).toBeVisible();
    await expect(win.getByRole('textbox')).toBeEnabled();
    await expect(win.getByTestId('permission-saved-rule')).toContainText('Saved rule: echo recorded');
    await win.getByTestId('permission-saved-rule').getByRole('link', { name: 'Settings > Permissions' }).click();
    await expect(win.getByRole('tab', { name: 'Permissions' })).toHaveAttribute('aria-selected', 'true');
    await expect(win.getByText('echo recorded', { exact: true })).toBeVisible();

    const session3 = await createSessionOverWs(win, repoDir, 'e2e-perm-3', 'Run echo recorded auto');
    await win.evaluate((id) => {
      window.location.hash = `#/session/${id}`;
    }, session3);

    await expect(win.getByText('Command ran and printed recorded.')).toBeVisible();
    await expect(win.getByText(/auto-allowed by rule/i)).toBeVisible();
    await expect(win.getByRole('button', { name: 'Allow', exact: true })).toHaveCount(0);

    await win.getByRole('button', { name: 'Settings' }).click();
    await expect(win.getByRole('heading', { name: 'Settings' })).toBeVisible();
    await win.getByRole('tab', { name: 'Permissions' }).click();
    await expect(win.getByText('echo recorded', { exact: true })).toBeVisible();

    await win.getByRole('tab', { name: 'General' }).click();
    await win.getByRole('button', { name: 'Light' }).click();
    await expect(win.locator('html')).toHaveAttribute('data-theme', 'light');

    await win.getByRole('tab', { name: 'Permissions' }).click();
    await win.getByRole('button', { name: /Delete/ }).first().click();
    await expect(win.getByText('No saved permission rules.')).toBeVisible();

    expect(errors).toEqual([]);
  } finally {
    await electronApp.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('asks before quitting while a session runs, and Cancel keeps the app open', async () => {
  const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-quit-e2e-')));
  const dataDir = path.join(tempRoot, 'data');
  const repoDir = path.join(tempRoot, 'repo');
  const rootsFile = path.join(tempRoot, 'roots');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo repo\n', 'utf8');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, shell: false });
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, shell: false });
  execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'],
    { cwd: repoDir, shell: false },
  );
  fs.writeFileSync(rootsFile, `${tempRoot}\n`, 'utf8');

  const { env, args } = e2eLaunch(tempRoot, { dataDir });
  env.AI_ORCHESTRATOR_QUOTA_IMPL_BIN = writeQuotaStub(tempRoot);
  env.AI_ORCHESTRATOR_ROOTS_FILE = rootsFile;
  env.AI_ORCHESTRATOR_FAKE_AGENT = path.resolve(import.meta.dirname, '../fake-agent/scenarios/permission.json');

  const electronApp = await launchE2eApp({ args, env });
  const quitDialogCalls = () =>
    electronApp.evaluate(() => (globalThis as { quitDialogCalls?: Array<{ message: string; detail: string }> }).quitDialogCalls ?? []);

  try {
    const win = await electronApp.firstWindow();
    await expect(win.locator('[data-testid="connection-dot"]')).toHaveAttribute('data-state', 'connected');

    const sessionId = await createSessionOverWs(win, repoDir, 'e2e-quit-1', 'Quit while waiting');
    await win.evaluate((id) => {
      window.location.hash = `#/session/${id}`;
    }, sessionId);
    await expect(win.getByRole('button', { name: 'Allow', exact: true })).toBeVisible();

    await answerQuitDialog(electronApp, CANCEL_BUTTON);
    await electronApp.evaluate(({ app }) => {
      app.quit();
    });
    await expect.poll(async () => (await quitDialogCalls()).length).toBe(1);
    const [asked] = await quitDialogCalls();
    expect(asked?.message).toBe('A session is still running.');
    expect(asked?.detail).toContain('- Quit while waiting');

    await win.waitForTimeout(500);
    expect(win.isClosed()).toBe(false);
    await expect(win.getByRole('button', { name: 'Allow', exact: true })).toBeVisible();

    await answerQuitDialog(electronApp, QUIT_BUTTON);
  } finally {
    await electronApp.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
