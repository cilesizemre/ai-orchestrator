import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { e2eLaunch, launchE2eApp } from './appEnv.js';
import type { Subscription } from '../../shared/types.js';
import { writeQuotaStub } from './quotaStub.js';

function subscription(overrides: Partial<Subscription> & Pick<Subscription, 'id' | 'name' | 'backend'>): Subscription {
  return {
    enabled: true,
    isDefault: false,
    configDir: null,
    preLaunchCommand: null,
    env: {},
    models: null,
    showQuota: true,
    ...overrides,
  };
}

const SUBSCRIPTIONS: Subscription[] = [
  subscription({
    id: 'codex',
    name: 'Codex · Personal',
    backend: 'codex',
    isDefault: true,
    env: { CODEX_HOME: '~/.codex-personal' },
  }),
  subscription({
    id: 'codex-work',
    name: 'Codex · Work',
    backend: 'codex',
    env: { CODEX_HOME: '~/.codex-work', API_TOKEN: 'xyz' },
  }),
  subscription({ id: 'agy', name: 'Antigravity', backend: 'agy', isDefault: true }),
  subscription({ id: 'opencode', name: 'OpenCode Go', backend: 'opencode', isDefault: true }),
  subscription({ id: 'deepseek', name: 'DeepSeek', backend: 'deepseek', isDefault: true }),
];

function readSubscriptions(dataDir: string): Subscription[] {
  const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8')) as {
    subscriptions: Subscription[];
  };
  return raw.subscriptions;
}

test('manages subscriptions in Settings and saves them to settings.json', async () => {
  const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-subs-e2e-')));
  const dataDir = path.join(tempRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ subscriptions: SUBSCRIPTIONS }), 'utf8');

  const { env, args } = e2eLaunch(tempRoot, { dataDir });
  env.AI_ORCHESTRATOR_QUOTA_IMPL_BIN = writeQuotaStub(tempRoot);

  const electronApp = await launchE2eApp({ args, env });

  try {
    const win = await electronApp.firstWindow();
    const errors: string[] = [];
    win.on('pageerror', (err) => errors.push(err.message));
    await expect(win.locator('[data-testid="connection-dot"]')).toHaveAttribute('data-state', 'connected');

    await win.getByRole('button', { name: 'Settings' }).click();
    await win.getByRole('tab', { name: 'Subscriptions' }).click();
    const list = win.getByRole('list', { name: 'Subscriptions' });
    await expect(list.getByRole('listitem')).toHaveCount(5);
    await expect(list.getByRole('listitem', { name: 'Codex · Personal' })).toBeVisible();
    expect(readSubscriptions(dataDir).filter((s) => s.backend === 'codex')).toHaveLength(2);
    await expect(list.getByRole('button', { name: 'Test OpenCode Go' })).toBeVisible();
    await expect(list.getByRole('button', { name: 'Test DeepSeek' })).toBeVisible();

    await win.getByRole('button', { name: 'Edit Codex · Work' }).click();
    const form = win.getByRole('form', { name: 'Edit subscription' });
    await expect(form.getByLabel('Value of API_TOKEN', { exact: true })).toHaveAttribute('type', 'password');
    await expect(form.getByLabel('Value of CODEX_HOME', { exact: true })).toHaveValue('~/.codex-work');
    await form.getByRole('button', { name: 'Add variable' }).click();
    await form.getByLabel('Variable 3 name', { exact: true }).fill('FOO');
    await form.getByLabel('Value of FOO', { exact: true }).fill('bar');
    await form.locator('label', { hasText: /^Default$/ }).click();
    await expect(form.getByRole('switch', { name: 'Default' })).toBeChecked();
    await form.getByRole('button', { name: 'Save' }).click();
    await expect(form).toHaveCount(0);
    await expect(list.getByRole('listitem', { name: 'Codex · Work' })).toContainText('Default');

    await expect
      .poll(() => readSubscriptions(dataDir).find((s) => s.id === 'codex-work')?.env)
      .toEqual({ CODEX_HOME: '~/.codex-work', API_TOKEN: 'xyz', FOO: 'bar' });
    expect(readSubscriptions(dataDir).find((s) => s.id === 'codex')?.isDefault).toBe(false);
    expect(fs.statSync(path.join(dataDir, 'settings.json')).mode & 0o777).toBe(0o600);

    await win.getByRole('button', { name: 'Duplicate Codex · Personal' }).click();
    await expect(list.getByRole('listitem', { name: 'Codex · Personal copy' })).toBeVisible();

    await win.getByRole('button', { name: 'Delete Codex · Personal copy' }).click();
    const dialog = win.getByRole('dialog', { name: 'Delete subscription?' });
    await expect(dialog).toContainText('No sessions use it.');
    await dialog.getByRole('button', { name: 'Delete' }).click();
    await expect(list.getByRole('listitem')).toHaveCount(5);

    await win.getByRole('switch', { name: 'DeepSeek enabled' }).dispatchEvent('click');
    await expect(win.getByRole('switch', { name: 'DeepSeek enabled' })).not.toBeChecked();
    await expect.poll(() => readSubscriptions(dataDir).find((s) => s.id === 'deepseek')?.enabled).toBe(false);

    expect(errors).toEqual([]);
  } finally {
    await electronApp.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
