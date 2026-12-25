import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { appWebSocketProtocols, e2eLaunch, launchE2eApp } from './appEnv.js';
import { writeQuotaStub } from './quotaStub.js';

function makeRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Demo repo\n', 'utf8');
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, shell: false });
  execFileSync('git', ['add', 'README.md'], { cwd: dir, shell: false });
  execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'],
    { cwd: dir, shell: false },
  );
}

function writeOpencodeSummary(stateRoot: string): void {
  const stageDir = path.join(stateRoot, 'st-e2e-quota');
  const roundDir = path.join(stageDir, 'round-1');
  fs.mkdirSync(roundDir, { recursive: true });
  fs.writeFileSync(
    path.join(stageDir, 'summary.json'),
    JSON.stringify({
      schema: 1,
      stage_id: 'st-e2e-quota',
      sessions: [
        { backend: 'opencode', session: 'ses-1', est_go_usage_usd: 0.75 },
        { backend: 'opencode', session: 'ses-2', est_go_usage_usd: 0.5 },
      ],
      updated_at: new Date().toISOString(),
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(roundDir, 'summary.json'), JSON.stringify({
    backend: 'opencode',
    status: 'quota',
    ended_at: new Date(Date.now() - 4 * 86_400_000).toISOString(),
    notes: ['OpenCode Go usage limit reached'],
  }), 'utf8');
}

async function createSessionOverWs(win: Page, repoPath: string, requestId: string, prompt: string): Promise<string> {
  return win.evaluate(
    async ({ repo, reqId, text, protocols }) => {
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
    { repo: repoPath, reqId: requestId, text: prompt, protocols: await appWebSocketProtocols(win) },
  );
}

test('runs two sessions at once, groups them by repo, keeps each chat, and shows quota', async () => {
  const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-multi-e2e-')));
  const dataDir = path.join(tempRoot, 'data');
  const alphaDir = path.join(tempRoot, 'alpha');
  const betaDir = path.join(tempRoot, 'beta');
  const binDir = path.join(tempRoot, 'bin');
  const stateRoot = path.join(tempRoot, 'state');
  const rootsFile = path.join(tempRoot, 'roots');

  fs.mkdirSync(dataDir, { recursive: true });
  makeRepo(alphaDir);
  makeRepo(betaDir);
  writeOpencodeSummary(stateRoot);
  fs.writeFileSync(rootsFile, `${tempRoot}\n`, 'utf8');

  const scenarioPath = path.resolve(import.meta.dirname, '../fake-agent/scenarios/permission.json');

  const { env, args } = e2eLaunch(tempRoot, { dataDir });
  env.AI_ORCHESTRATOR_ROOTS_FILE = rootsFile;
  env.AI_ORCHESTRATOR_FAKE_AGENT = scenarioPath;
  env.AI_ORCHESTRATOR_STATE_ROOT = stateRoot;
  env.AI_ORCHESTRATOR_QUOTA_IMPL_BIN = writeQuotaStub(binDir);

  const electronApp = await launchE2eApp({ args, env });

  try {
    const win = await electronApp.firstWindow();
    const errors: string[] = [];
    win.on('pageerror', (err) => errors.push(err.message));

    await expect(win.locator('[data-testid="connection-dot"]')).toHaveAttribute('data-state', 'connected');

    const quota = win.getByTestId('quota-block');
    const viewLimits = quota.getByRole('button', { name: /View limits/i });
    const details = win.getByTestId('quota-details');
    const sidebar = win.getByRole('navigation', { name: 'Sessions' });
    await expect(viewLimits).toContainText('1 exhausted · 1 low');
    await expect(details).toBeHidden();
    const sidebarBounds = await sidebar.boundingBox();

    await viewLimits.click();
    await expect(details).toBeVisible();
    expect(await sidebar.boundingBox()).toEqual(sidebarBounds);
    const detailsBounds = await details.boundingBox();
    expect(detailsBounds!.x).toBeGreaterThanOrEqual(sidebarBounds!.x + sidebarBounds!.width);

    const agy = details.getByTestId('quota-provider-agy');
    await expect(agy.locator('summary')).toBeVisible();
    await expect(agy.getByTestId('quota-agy-row')).toHaveCount(4);
    await expect(agy).toContainText('Gemini');
    await expect(agy).toContainText('Claude/GPT');
    await expect(agy.getByText('64% left')).toBeVisible();
    await expect(agy.getByText('2% left', { exact: true })).toBeVisible();
    await expect(agy.getByText('0% left', { exact: true })).toBeVisible();
    await expect(agy.getByText('Disabled', { exact: false })).toBeVisible();

    await expect(details.getByTestId('quota-provider-claude')).toHaveCount(0);

    const codex = details.getByTestId('quota-provider-codex');
    await codex.locator('summary').click();
    await expect(codex.getByText('72% left')).toBeVisible();
    await expect(agy.getByText('64% left')).toBeHidden();

    const opencode = details.getByTestId('quota-provider-opencode');
    await expect(opencode.locator('summary')).toContainText('50% monthly');
    await opencode.locator('summary').click();
    const opencodeRows = opencode.getByTestId('quota-opencode-row');
    await expect(opencodeRows).toHaveCount(3);
    await expect(opencodeRows.filter({ hasText: '5h' })).toContainText('100% left');
    await expect(opencodeRows.filter({ hasText: 'weekly' })).toContainText('100% left');
    await expect(opencodeRows.filter({ hasText: 'monthly' })).toContainText('50% left');
    await expect(opencode.getByTestId('quota-opencode-limit')).toBeHidden();
    const deepseek = details.getByTestId('quota-provider-deepseek');
    await deepseek.locator('summary').click();
    await expect(deepseek.getByText(/no live quota \(paid per token\)/i)).toBeVisible();
    const reachedWindow = await details.evaluate((element) => {
      let received = false;
      const onEscape = () => { received = true; };
      window.addEventListener('keydown', onEscape);
      element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      window.removeEventListener('keydown', onEscape);
      return received;
    });
    expect(reachedWindow).toBe(false);
    await win.keyboard.press('Escape');
    await expect(details).toBeHidden();
    await expect(viewLimits).toBeFocused();
    await viewLimits.press('Enter');
    await expect(details).toBeVisible();
    await details.getByRole('button', { name: 'Close quota limits' }).click();
    await expect(details).toBeHidden();

    const [alphaId, betaId] = await Promise.all([
      createSessionOverWs(win, alphaDir, 'e2e-alpha', 'Alpha task'),
      createSessionOverWs(win, betaDir, 'e2e-beta', 'Beta task'),
    ]);

    const alphaGroup = win.getByRole('group', { name: 'alpha', exact: true });
    const betaGroup = win.getByRole('group', { name: 'beta', exact: true });
    const alphaItem = alphaGroup.locator(`[data-session-id="${alphaId}"]`);
    const betaItem = betaGroup.locator(`[data-session-id="${betaId}"]`);
    await expect(alphaItem).toContainText('Alpha task');
    await expect(alphaItem).toContainText('⎇ main');
    await expect(betaItem).toContainText('Beta task');
    await expect(alphaItem.getByTestId('session-dot')).toHaveAttribute('data-status', 'waiting');
    await expect(betaItem.getByTestId('session-dot')).toHaveAttribute('data-status', 'waiting');

    await betaItem.click();
    await expect(win.locator('main header')).toContainText('Beta task');
    await win.getByRole('button', { name: 'Allow', exact: true }).click();
    await expect(win.getByText('Command ran and printed recorded.')).toBeVisible();
    await expect(betaItem.getByTestId('session-dot')).toHaveAttribute('data-status', 'idle');

    const alphaDot = alphaItem.getByTestId('session-dot');
    await expect(alphaDot).toHaveAttribute('data-status', 'waiting');
    const warnColor = await win.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.color = getComputedStyle(document.documentElement).getPropertyValue('--warn').trim();
      document.body.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    });
    await expect(alphaDot).toHaveCSS('background-color', warnColor);

    await alphaItem.click();
    await expect(win.locator('main header')).toContainText('Alpha task');
    await expect(win.getByRole('button', { name: 'Allow', exact: true })).toBeVisible();
    await expect(win.getByText('Command ran and printed recorded.')).toHaveCount(0);

    await betaItem.click();
    await expect(win.locator('main header')).toContainText('Beta task');
    await expect(win.getByText('Command ran and printed recorded.')).toBeVisible();
    await expect(win.getByRole('button', { name: 'Allow', exact: true })).toHaveCount(0);
    await expect(alphaDot).toHaveAttribute('data-status', 'waiting');

    await win.getByRole('button', { name: /New session/ }).click();
    await expect(win.getByRole('heading', { name: 'What should we do?' })).toBeVisible();
    await win.getByLabel('Repository').selectOption(alphaDir);
    await expect(win.getByLabel('Checkout')).toHaveValue('worktree');
    const promptBox = win.getByLabel('What should we do?');
    await promptBox.fill('Gamma task');
    await expect(win.getByRole('button', { name: '⏎ Start' })).toBeEnabled();
    await promptBox.press('Enter');

    await expect(win.locator('main header')).toContainText('Gamma task');
    const alphaItems = alphaGroup.getByTestId('session-item');
    await expect(alphaItems).toHaveCount(2);
    await expect(alphaItems.first()).toContainText('Gamma task');
    await expect(alphaItems.first()).toContainText('⎇ ai/');
    await expect(alphaItems.nth(1)).toContainText('Alpha task');
    await expect(betaGroup.getByTestId('session-item')).toHaveCount(1);

    expect(errors).toEqual([]);
  } finally {
    await electronApp.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
