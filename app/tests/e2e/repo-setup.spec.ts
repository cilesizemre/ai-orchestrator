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

test('chooses a plain non-Git folder from the repository dropdown and manages it in Settings', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'repo-setup-plain-')));
  const repo = path.join(root, 'existing-repo');
  const plain = path.join(root, 'plain-notes');
  fs.mkdirSync(repo);
  fs.mkdirSync(plain);
  const launch = e2eLaunch(root, { dataDir: path.join(root, 'data') });
  const roots = path.join(launch.homeDir, '.config', 'deepseek-impl', 'roots');
  fs.mkdirSync(path.dirname(roots), { recursive: true });
  fs.writeFileSync(roots, repo + '\n');
  execFileSync('/usr/bin/git', ['init', '-b', 'main'], { cwd: repo, env: launch.env });
  launch.env.AI_ORCHESTRATOR_QUOTA_IMPL_BIN = writeQuotaStub(root);
  const app = await launchE2eApp(launch);

  try {
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = (async (_window, options) => {
        if (!options?.properties?.includes('openDirectory')) throw new Error('Expected a directory picker');
        if (!options?.properties?.includes('createDirectory')) throw new Error('Expected createDirectory in the picker');
        return { canceled: false, filePaths: [folder] };
      }) as typeof dialog.showOpenDialog;
    }, plain);

    const win = await app.firstWindow();
    const prompt = win.getByRole('textbox', { name: 'What should we do?' });
    await prompt.fill('Take notes in a plain folder');
    const selection = win.getByRole('combobox', { name: 'Repository', exact: true });
    await expect(selection).toHaveValue(repo);
    await selection.selectOption('__choose_folder__');

    await expect(selection).toHaveValue(plain);
    await expect(selection.getByRole('option', { name: 'plain-notes (folder)' })).toBeAttached();
    const checkout = win.getByLabel('Checkout');
    await expect(checkout).toHaveValue('current');
    await expect(checkout.getByRole('option', { name: 'Current folder' })).toBeAttached();
    await expect(checkout.getByRole('option', { name: 'New worktree' })).toBeDisabled();
    await expect(win.getByText('This folder is not a Git repository.', { exact: false })).toBeVisible();
    await expect(prompt).toHaveValue('Take notes in a plain folder');
    await expect.poll(() => fs.readFileSync(roots, 'utf8')).toBe(repo + '\n' + plain + '\n');

    await win.getByRole('button', { name: 'Settings', exact: true }).click();
    const folders = win.getByRole('region', { name: 'Workspace folders' });
    await expect(folders.getByText(repo, { exact: true })).toBeVisible();
    await expect(folders.getByText(plain, { exact: true })).toBeVisible();
    await folders.getByRole('button', { name: `Remove ${plain}` }).click();
    await expect(folders.getByText(plain, { exact: true })).toHaveCount(0);
    await expect.poll(() => fs.readFileSync(roots, 'utf8')).toBe(repo + '\n');
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
