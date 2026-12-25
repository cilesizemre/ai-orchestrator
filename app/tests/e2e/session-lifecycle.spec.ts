import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { appWebSocketProtocols, e2eLaunch, launchE2eApp } from './appEnv.js';
import { writeQuotaStub } from './quotaStub.js';

function makeRepo(dir: string, env?: NodeJS.ProcessEnv): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Demo repo\n', 'utf8');
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, shell: false, env });
  execFileSync('git', ['add', 'README.md'], { cwd: dir, shell: false, env });
  execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'],
    { cwd: dir, shell: false, env },
  );
}

async function createSessionOverWs(
  win: Page,
  repoPath: string,
  requestId: string,
  prompt: string,
): Promise<string> {
  return win.evaluate(
    async ({ repo, reqId, text, protocols }) => {
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${protocol}//${window.location.host}/ws`, protocols);
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve(), { once: true });
        ws.addEventListener('error', () => reject(new Error('WS failed to open')), { once: true });
      });

      const id = await new Promise<string>((resolve, reject) => {
        const timer = window.setTimeout(
          () => reject(new Error('Timed out waiting for session.create')),
          10_000,
        );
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
              coordinator: { backend: 'agy', model: 'neon', effort: 'high', mode: 'auto' },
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

test('marks a session done, unfolds Done group, reopens, and deletes it from disk', async () => {
  const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-lifecycle-e2e-')));
  const dataDir = path.join(tempRoot, 'data');
  const alphaDir = path.join(tempRoot, 'alpha');
  const binDir = path.join(tempRoot, 'bin');
  const stateRoot = path.join(tempRoot, 'state');
  const rootsFile = path.join(tempRoot, 'roots');

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  makeRepo(alphaDir);
  fs.writeFileSync(rootsFile, `${tempRoot}\n`, 'utf8');

  const scenarioPath = path.resolve(import.meta.dirname, '../fake-agent/scenarios/hello.json');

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

    const sessionId = await createSessionOverWs(win, alphaDir, 'e2e-lifecycle', 'Say hello');
    const alphaGroup = win.getByRole('group', { name: 'alpha', exact: true });
    const sessionItem = alphaGroup.locator(`[data-session-id="${sessionId}"]`);

    await expect(sessionItem).toContainText('Greeting');
    await expect(sessionItem.getByTestId('session-dot')).toHaveAttribute('data-status', 'idle');

    await sessionItem.hover();
    await sessionItem.locator('..').getByTestId('session-menu-button').click();
    const menu = win.getByTestId('session-row-menu');
    await expect(menu).toBeVisible();
    await menu.getByRole('menuitem', { name: 'Mark as done', exact: true }).click();

    const markDoneDialog = win.locator('dialog[open]');
    await expect(markDoneDialog).toBeVisible();
    await markDoneDialog.getByRole('button', { name: 'Mark as done', exact: true }).click();

    const doneGroup = alphaGroup.getByTestId('done-group');
    await expect(doneGroup).toBeVisible();
    await expect(doneGroup.getByTestId('done-group-toggle')).toHaveAttribute('aria-expanded', 'false');
    await expect(doneGroup.getByTestId('done-group-list')).toHaveCount(0);

    await doneGroup.getByTestId('done-group-toggle').click();
    await expect(doneGroup.getByTestId('done-group-toggle')).toHaveAttribute('aria-expanded', 'true');
    const doneSessionItem = doneGroup.getByTestId('done-group-list').locator(`[data-session-id="${sessionId}"]`);
    await expect(doneSessionItem).toBeVisible();

    await doneSessionItem.click();
    await expect(win.locator('main header')).toContainText('Greeting');
    await expect(win.getByTestId('session-panel')).toBeVisible();

    await doneSessionItem.hover();
    await doneSessionItem.locator('..').getByTestId('session-menu-button').click();
    await expect(menu).toBeVisible();
    await menu.getByRole('menuitem', { name: 'Reopen', exact: true }).click();

    await expect(alphaGroup.getByTestId('done-group')).toHaveCount(0);
    await expect(sessionItem).toBeVisible();

    await sessionItem.hover();
    await sessionItem.locator('..').getByTestId('session-menu-button').click();
    await expect(menu).toBeVisible();
    await menu.getByRole('menuitem', { name: 'Delete…', exact: true }).click();

    const deleteDialog = win.locator('dialog[open]');
    await expect(deleteDialog).toBeVisible();
    await deleteDialog.getByRole('button', { name: 'Delete', exact: true }).click();

    await expect(win.locator(`[data-session-id="${sessionId}"]`)).toHaveCount(0);
    expect(fs.existsSync(path.join(dataDir, 'sessions', sessionId))).toBe(false);

    expect(errors).toEqual([]);
  } finally {
    await electronApp.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('keeps a manual session title through later agent titles and an Electron restart', async () => {
  test.setTimeout(60_000);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-rename-e2e-')));
  const dataDir = path.join(root, 'data');
  const repo = path.join(root, 'repo');
  const launch = e2eLaunch(root, { dataDir });
  const roots = path.join(root, 'roots');
  const scenario = path.join(root, 'scenario.json');
  const task = 'Make the billing retry worker safe';
  const manualTitle = 'Billing retry follow-up';
  const sendPrompt = async (page: Page, text: string) => {
    const composer = page.getByRole('textbox', { name: 'Message the coordinator' });
    await expect(composer).toBeEnabled();
    await composer.fill(text);
    await composer.press('Enter');
  };

  let electronApp: Awaited<ReturnType<typeof launchE2eApp>> | undefined;
  try {
    makeRepo(repo, launch.env);
    fs.writeFileSync(roots, repo + '\n');
    fs.writeFileSync(scenario, JSON.stringify({
      steps: [
        { expect: 'prompt' },
        { update: { sessionUpdate: 'session_info_update', title: 'Coordinator title' } },
        { stop: 'end_turn' },
        { expect: 'prompt' },
        { update: { sessionUpdate: 'session_info_update', title: 'Late coordinator title' } },
        { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Second reply' }, messageId: 'second' } },
        { stop: 'end_turn' },
      ],
    }));
    Object.assign(launch.env, {
      AI_ORCHESTRATOR_ROOTS_FILE: roots,
      AI_ORCHESTRATOR_FAKE_AGENT: scenario,
      AI_ORCHESTRATOR_QUOTA_IMPL_BIN: writeQuotaStub(root),
    });
    electronApp = await launchE2eApp(launch);
    const page = await electronApp.firstWindow();
    await expect(page.getByTestId('connection-dot')).toHaveAttribute('data-state', 'connected');
    const id = await createSessionOverWs(page, repo, 'rename-create', task);
    const row = page.locator(`[data-session-id="${id}"]`);
    await expect(row).toHaveAttribute('title', `Coordinator title\n${task}`);
    await expect(row.getByTestId('session-dot')).toHaveAttribute('data-status', 'idle');
    await row.hover();
    await row.locator('..').getByTestId('session-menu-button').click();
    await page.getByRole('menuitem', { name: 'Rename…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Rename session' });
    const input = dialog.getByRole('textbox', { name: 'Session title' });
    await expect(input).toHaveValue('Coordinator title');
    await input.fill('   ');
    await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
    await input.fill(`  ${manualTitle}  `);
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(row).toHaveAttribute('title', `${manualTitle}\n${task}`);
    await row.click();
    await sendPrompt(page, 'Check the retry path again');
    await expect(page.getByText('Second reply', { exact: true })).toBeVisible();
    await expect(row.getByTestId('session-dot')).toHaveAttribute('data-status', 'idle');
    await expect(row).toHaveAttribute('title', `${manualTitle}\n${task}`);
    await electronApp.close();
    electronApp = undefined;

    electronApp = await launchE2eApp(launch);
    const reopenedPage = await electronApp.firstWindow();
    const reopenedRow = reopenedPage.locator(`[data-session-id="${id}"]`);
    await expect(reopenedRow).toHaveAttribute('title', `${manualTitle}\n${task}`);
    await reopenedRow.click();
    await expect(reopenedPage.locator('main header')).toContainText(manualTitle);
    const persisted = JSON.parse(fs.readFileSync(path.join(dataDir, 'sessions', id, 'session.json'), 'utf8'));
    expect(persisted).toMatchObject({ title: manualTitle, manualTitle: true, promptPreview: task });
  } finally {
    await electronApp?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
