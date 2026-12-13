import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type ElectronApplication } from '@playwright/test';
import { SessionStore } from '../../server/sessions/sessionStore.js';
import type { MenuCommand } from '../../shared/menuCommands.js';
import { e2eLaunch, launchE2eApp } from './appEnv.js';
import { writeQuotaStub } from './quotaStub.js';

function clickMenu(app: ElectronApplication, command: MenuCommand | 'check-for-updates') {
  return app.evaluate(async ({ app, BrowserWindow, Menu }, id) => {
    const win = BrowserWindow.getAllWindows()[0];
    const item = Menu.getApplicationMenu()?.getMenuItemById(id);
    if (!win || !item) throw new Error(`Missing primary window or native menu item ${id}`);
    if (!win.isFocused()) {
      const focused = new Promise<void>((resolve) => win.once('focus', resolve));
      app.focus({ steal: true });
      win.focus();
      if (!win.isFocused()) await focused;
    }
    item.click({}, win, win.webContents);
    return { label: item.label, accelerator: item.accelerator };
  }, command);
}

test('runs native menu commands for Settings, session cycling, Summary and Stop', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-menu-')));
  const dataDir = path.join(root, 'data');
  const repo = path.join(root, 'repo');
  const rootsFile = path.join(root, 'roots');
  const launch = e2eLaunch(root, { dataDir });
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'README.md'), 'Temporary repo\n');
  fs.writeFileSync(rootsFile, `${root}\n`);
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, env: launch.env });
  execFileSync('git', ['add', 'README.md'], { cwd: repo, env: launch.env });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'], { cwd: repo, env: launch.env });

  launch.env.AI_ORCHESTRATOR_ROOTS_FILE = rootsFile;
  launch.env.AI_ORCHESTRATOR_QUOTA_IMPL_BIN = writeQuotaStub(root);
  launch.env.AI_ORCHESTRATOR_FAKE_AGENT = path.resolve(import.meta.dirname, '../fake-agent/scenarios/permission.json');

  const store = new SessionStore(dataDir);
  for (const [id, title, createdAt, done] of [
    ['older', 'Older session', '2026-01-01T12:00:00Z', false],
    ['newer', 'Newer session', '2026-01-02T12:00:00Z', false],
    ['done', 'Folded session', '2026-01-03T12:00:00Z', true],
  ] as const) {
    await store.put({
      id, title, repo, checkout: { kind: 'current', path: repo, branch: 'main' },
      team: { coordinator: { backend: 'codex', model: 'sol', effort: 'high', mode: 'auto' }, implementers: [] },
      mode: 'auto', acpSessionId: null, status: 'disconnected',
      createdAt, updatedAt: createdAt, doneAt: done ? createdAt : null,
    });
  }

  let app: ElectronApplication | undefined;
  try {
    app = await launchE2eApp(launch);
    const win = await app.firstWindow();
    await expect(win.getByTestId('session-item')).toHaveCount(2);
    await expect(win.getByRole('heading', { name: 'What should we do?' })).toBeVisible();

    const settingsMenu = await clickMenu(app, 'open-settings');
    expect(settingsMenu).toEqual({ label: 'Settings…', accelerator: 'CmdOrCtrl+,' });
    await expect(win.getByRole('heading', { name: 'Settings' })).toBeVisible();
    await win.getByRole('tab', { name: 'Notifications' }).click();
    await clickMenu(app, 'open-settings');
    await expect(win.getByRole('tab', { name: 'Notifications' })).toHaveAttribute('aria-selected', 'true');

    const summary = win.getByTestId('session-panel');
    await expect(summary).toBeVisible();
    await clickMenu(app, 'toggle-summary');
    await expect(summary).toHaveCount(0);
    await clickMenu(app, 'toggle-summary');
    await expect(summary).toBeVisible();

    const selected = win.locator('[data-testid="session-item"][aria-current="page"]');
    await clickMenu(app, 'next-session');
    await expect(selected).toHaveAttribute('data-session-id', 'newer');
    await clickMenu(app, 'previous-session');
    await expect(selected).toHaveAttribute('data-session-id', 'older');
    await clickMenu(app, 'next-session');
    await expect(selected).toHaveAttribute('data-session-id', 'newer');

    await win.evaluate(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', metaKey: true, cancelable: true }));
    });
    await expect(selected).toHaveAttribute('data-session-id', 'newer');

    await win.getByRole('button', { name: 'Actions for Newer session' }).click();
    await win.getByRole('menuitem', { name: 'Delete…' }).click();
    const confirmation = win.locator('dialog[open]');
    await expect(confirmation).toBeVisible();
    await clickMenu(app, 'new-session');
    await clickMenu(app, 'toggle-summary');
    await confirmation.getByRole('button', { name: 'Cancel' }).click();
    await expect(selected).toHaveAttribute('data-session-id', 'newer');
    await expect(summary).toBeVisible();

    await clickMenu(app, 'stop-session');
    await expect(selected).toHaveAttribute('data-session-id', 'newer');
    const newSessionMenu = await clickMenu(app, 'new-session');
    expect(newSessionMenu).toEqual({ label: 'New Session', accelerator: 'CmdOrCtrl+N' });
    const prompt = win.getByRole('textbox', { name: 'What should we do?' });
    await prompt.fill('Test the Stop menu command');
    await win.getByRole('button', { name: '⏎ Start' }).click();
    await expect(selected.getByTestId('session-dot')).toHaveAttribute('data-status', 'waiting');

    await clickMenu(app, 'stop-session');
    await expect(selected.getByTestId('session-dot')).toHaveAttribute('data-status', 'idle');
    await expect(win.getByRole('main').getByText('Stopped by you')).toBeVisible();
  } finally {
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('opens the native update check from below About and explains when the updater is unavailable', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-update-menu-')));
  const launch = e2eLaunch(root, { dataDir: path.join(root, 'data') });
  launch.env.AI_ORCHESTRATOR_QUOTA_IMPL_BIN = writeQuotaStub(root);

  let app: ElectronApplication | undefined;
  try {
    const electronApp = await launchE2eApp(launch);
    app = electronApp;
    const win = await electronApp.firstWindow();
    await expect(win.getByTestId('connection-dot')).toHaveAttribute('data-state', 'connected');

    const previousRole = await electronApp.evaluate(({ app, Menu }) => {
      const appMenu = Menu.getApplicationMenu()?.items.find((item) => item.label === app.name)?.submenu;
      const index = appMenu?.items.findIndex((item) => item.id === 'check-for-updates') ?? -1;
      return index > 0 ? appMenu?.items[index - 1]?.role : undefined;
    });
    expect(previousRole).toBe('about');

    const menuItem = await clickMenu(electronApp, 'check-for-updates');
    expect(menuItem.label).toBe('Check for Updates…');
    expect(menuItem.accelerator).toBeFalsy();
    await expect.poll(() => electronApp.evaluate(() => {
      return Reflect.get(globalThis, 'quitDialogCalls');
    })).toEqual([
      expect.objectContaining({
        message: 'Check for Updates is unavailable',
        detail: expect.stringContaining('npm --prefix app run install-app'),
      }),
    ]);
  } finally {
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
