import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { e2eLaunch, launchE2eApp } from './appEnv.js';
import { writeQuotaStub } from './quotaStub.js';

function seedStage(stateRoot: string, repo: string, id: string, updatedAt: string): string {
  const directory = path.join(stateRoot, id);
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, 'repo'), `${repo}\n`);
  fs.writeFileSync(path.join(directory, 'summary.json'), JSON.stringify({
    final_status: 'failed', reason: 'child_failed', updated_at: updatedAt, exit_code: 5,
  }));
  return directory;
}

test('lists terminal stages without sessions and prunes only the confirmed old stage in Electron', async () => {
  test.setTimeout(60_000);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-repo-stages-')));
  let app: Awaited<ReturnType<typeof launchE2eApp>> | undefined;
  try {
    const repo = path.join(root, 'projects', 'repo with spaces');
    fs.mkdirSync(repo, { recursive: true });
    const launch = e2eLaunch(root, { dataDir: path.join(root, 'app-data') });
    const roots = path.join(root, 'roots');
    fs.writeFileSync(roots, `${path.dirname(repo)}\n`);
    Object.assign(launch.env, {
      AI_ORCHESTRATOR_ROOTS_FILE: roots,
      AI_ORCHESTRATOR_QUOTA_IMPL_BIN: writeQuotaStub(root),
    });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, env: launch.env, stdio: 'pipe' });
    const expired = seedStage(launch.stateRoot, repo, 'st-expired-terminal', '2000-01-01T00:00:00Z');
    const recent = seedStage(launch.stateRoot, repo, 'st-recent-terminal', new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'));

    app = await launchE2eApp(launch);
    const win = await app.firstWindow();
    await expect(win.getByTestId('connection-dot')).toHaveAttribute('data-state', 'connected');
    await expect(win.getByTestId('sidebar').getByText('No sessions yet.')).toBeVisible();
    await win.getByRole('button', { name: 'Settings', exact: true }).click();
    await win.getByRole('tab', { name: 'Stages', exact: true }).click();
    const panel = win.getByRole('tabpanel', { name: 'Stages' });
    await expect(panel.getByRole('combobox', { name: 'Repository', exact: true })).toHaveValue(repo);
    await expect(panel.getByRole('rowheader', { name: 'st-expired-terminal' })).toBeVisible();
    await expect(panel.getByRole('rowheader', { name: 'st-recent-terminal' })).toBeVisible();
    await expect(panel.getByText('Lock free')).toBeVisible();

    await panel.getByRole('button', { name: 'Prune old stages' }).click();
    const dialog = win.getByRole('dialog', { name: 'Prune old stages' });
    await expect(dialog.getByLabel('Older than (days)')).toHaveValue('30');
    await dialog.getByRole('button', { name: 'Preview prune' }).click();
    await expect(dialog.getByText('st-expired-terminal')).toBeVisible();
    await expect(dialog.getByText('st-recent-terminal')).toHaveCount(0);
    await expect(dialog.getByText(/^Would free/)).toBeVisible();
    expect(fs.existsSync(expired)).toBe(true);

    await dialog.getByRole('button', { name: 'Confirm prune' }).click();
    await expect(panel.getByLabel('Prune result')).toContainText('removed: st-expired-terminal');
    await expect(panel.getByRole('rowheader', { name: 'st-expired-terminal' })).toHaveCount(0);
    await expect(panel.getByRole('rowheader', { name: 'st-recent-terminal' })).toBeVisible();
    expect(fs.existsSync(expired)).toBe(false);
    expect(fs.existsSync(recent)).toBe(true);
  } finally {
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
