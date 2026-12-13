import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { e2eLaunch, launchE2eApp } from './appEnv.js';
import { writeQuotaStub } from './quotaStub.js';

test('allows a repository through the native folder picker and preserves the draft', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'repo-setup-electron-')));
  const repo = path.join(root, 'example repo');
  fs.mkdirSync(repo);
  const launch = e2eLaunch(root, { dataDir: path.join(root, 'data') });
  const roots = path.join(launch.homeDir, '.config', 'deepseek-impl', 'roots');
  fs.mkdirSync(path.dirname(roots), { recursive: true });
  fs.writeFileSync(roots, '');
  execFileSync('/usr/bin/git', ['init', '-b', 'main'], { cwd: repo, env: launch.env });
  launch.env.AI_ORCHESTRATOR_QUOTA_IMPL_BIN = writeQuotaStub(root);
  const app = await launchE2eApp(launch);

  try {
    await app.evaluate(({ dialog }, folder) => {
      let calls = 0;
      dialog.showOpenDialog = (async (_window, options) => {
        if (!options?.properties?.includes('openDirectory')) throw new Error('Expected a directory picker');
        calls += 1;
        return calls === 1 ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [folder] };
      }) as typeof dialog.showOpenDialog;
    }, repo);

    const win = await app.firstWindow();
    const section = win.getByRole('region', { name: 'Repository setup' });
    await expect(section.getByText(roots)).toBeVisible();
    const choose = section.getByRole('button', { name: 'Choose a folder…' });
    const prompt = win.getByRole('textbox', { name: 'What should we do?' });
    await prompt.fill('Keep my first task while adding a folder');
    await expect(win.getByRole('button', { name: '⏎ Start' })).toHaveAccessibleDescription('Pick a repository.');
    await choose.click();
    await expect(choose).toBeEnabled();
    expect(fs.readFileSync(roots, 'utf8')).toBe('');
    await choose.click();

    await expect(win.getByRole('combobox', { name: 'Repository', exact: true })).toHaveValue(repo);
    const checkout = win.getByLabel('Checkout');
    await expect(checkout).toHaveValue('current');
    await expect(checkout.getByRole('option', { name: 'New worktree' })).toBeDisabled();
    await expect(prompt).toHaveValue('Keep my first task while adding a folder');
    await expect(section).toHaveCount(0);
    expect(fs.readFileSync(roots, 'utf8')).toBe(repo + '\n');

    await win.reload();
    await expect(win.getByRole('combobox', { name: 'Repository', exact: true })).toHaveValue(repo);
    await expect(checkout).toHaveValue('current');
    await expect(checkout.getByRole('option', { name: 'New worktree' })).toBeDisabled();
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
