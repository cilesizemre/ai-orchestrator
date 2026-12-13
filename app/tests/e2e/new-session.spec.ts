import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { e2eLaunch, launchE2eApp } from './appEnv.js';
import type { Team } from '../../shared/types.js';
import { writeQuotaStub } from './quotaStub.js';

function readSavedSubscriptionIds(dataDir: string, repo: string): { lastTeam?: string; repoTeam?: string } | null {
  const settingsPath = path.join(dataDir, 'settings.json');
  if (!fs.existsSync(settingsPath)) {
    return null;
  }
  const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as {
    lastTeam?: Team | null;
    lastTeamByRepo?: Record<string, Team>;
  };
  return {
    lastTeam: raw.lastTeam?.coordinator.subscriptionId,
    repoTeam: raw.lastTeamByRepo?.[repo]?.coordinator.subscriptionId,
  };
}

for (const [backend, withProfile] of [['agy', false], ['codex', false], ['codex', true]] as const) {
const title = withProfile
  ? 'reviews a real CLI profile before Start and saves its fixed-effort chain'
  : `starts a ${backend} session on Enter and opens chat with the fake agent reply`;
test(title, async () => {
  const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-new-sess-e2e-')));
  const dataDir = path.join(tempRoot, 'data');
  const repoDir = path.join(tempRoot, 'demo-repo');
  const binDir = path.join(tempRoot, 'bin');
  const rootsFile = path.join(tempRoot, 'roots');

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo repo\n', 'utf8');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, shell: false });
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, shell: false });
  execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'],
    { cwd: repoDir, shell: false },
  );

  fs.writeFileSync(rootsFile, `${tempRoot}\n`, 'utf8');

  const scenarioPath = path.resolve(import.meta.dirname, '../fake-agent/scenarios/hello.json');

  const { env, args, homeDir } = e2eLaunch(tempRoot, { dataDir });
  const delayProfile = backend === 'agy' || withProfile;
  if (delayProfile) {
    fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({
      lastRepo: repoDir,
      lastTeamByRepo: {
        [repoDir]: {
          coordinator: { backend, model: backend === 'agy' ? 'neon' : 'sol', effort: 'high', mode: 'auto', subscriptionId: backend },
          implementers: [{ backend: 'codex', maxEffort: 'low' }],
        },
      },
    }));
  }
  if (withProfile) {
    env.AI_PROFILES_FILE = path.join(homeDir, 'profiles.json');
    fs.writeFileSync(env.AI_PROFILES_FILE, JSON.stringify({
      schema: 1,
      repos: { [repoDir]: { implementor: 'opencode:high+fixed,agy' } },
    }), { mode: 0o600 });
  }
  env.AI_ORCHESTRATOR_QUOTA_IMPL_BIN = writeQuotaStub(binDir);
  env.AI_ORCHESTRATOR_ROOTS_FILE = rootsFile;
  env.AI_ORCHESTRATOR_FAKE_AGENT = scenarioPath;

  const electronApp = await launchE2eApp({ args, env });
  let releaseProfile = () => {};

  try {
    const win = await electronApp.firstWindow();
    const errors: string[] = [];
    win.on('pageerror', (err) => errors.push(err.message));

    if (delayProfile) {
      const gate = new Promise<void>((resolve) => { releaseProfile = resolve; });
      await win.route('**/api/cli/profiles?*', async (route) => {
        await gate;
        await route.continue();
      });
      await win.reload();
    }

    await expect(win.locator('[data-testid="connection-dot"]')).toHaveAttribute('data-state', 'connected');
    await expect(win.getByRole('heading', { name: 'What should we do?' })).toBeVisible();

    const repoSelect = win.getByLabel('Repository');
    await expect(repoSelect).toHaveValue(repoDir);

    const promptBox = win.getByLabel('What should we do?');
    await promptBox.focus();
    await win.keyboard.press('Tab');
    await expect(win.getByRole('button', { name: 'Attach files' })).toBeFocused();
    await win.keyboard.press('Tab');
    await expect(repoSelect).toBeFocused();
    await expect(repoSelect).toHaveCSS('outline-style', 'solid');
    await expect(repoSelect).toHaveCSS('outline-width', '2px');

    if (!delayProfile) {
      await expect(win.getByLabel('Coordinator subscription')).toHaveValue('codex');
      await expect(win.getByTestId('active-team-preview').getByText('Codex', { exact: true }).first()).toBeVisible();
    }
    await promptBox.fill('Say hello from the new session');
    const start = win.getByRole('button', { name: '⏎ Start' });
    if (delayProfile) {
      await expect(win.getByText('Loading profile defaults…')).toBeVisible();
      await expect(start).toBeDisabled();
    } else {
      await expect(start).toBeEnabled();
    }
    await promptBox.press('Enter');
    releaseProfile();

    if (withProfile) {
      await expect(win.getByText('Profile defaults changed the team. Review it, then press Enter or select Start.')).toBeVisible();
      await expect(win.getByText('Team defaults from profile')).toBeVisible();
      await expect(win.getByText('Hello, world!')).toHaveCount(0);
      await expect(win.getByTestId('implementer-row-codex')).toHaveCount(0);
      const fixed = win.getByTestId('implementer-row-opencode').getByRole('checkbox', { name: 'Allow fixed-effort models' });
      const command = win.getByTestId('cli-command');
      await expect(fixed).toBeChecked();
      await fixed.uncheck();
      await expect(command).toContainText('--implementor opencode:high,agy');
      await fixed.check();
      await expect(command).toContainText('--implementor opencode:high+fixed,agy');
      await expect(win.getByRole('list', { name: 'Terminal launch routes and warnings' })).toContainText('opencode');
      await start.click();
    }
    await expect(win.getByText('Hello, world!')).toBeVisible();
    await expect(win.getByTestId('coordinator-pill')).toHaveText(backend === 'agy' ? 'Antigravity · neon · high' : 'Codex · ChatGPT · sol · high');

    await win.locator('main header summary').focus();
    await win.keyboard.press('Shift+Tab');
    await expect(win.getByRole('button', { name: 'Skip to composer' })).toBeFocused();
    await win.keyboard.press('Enter');
    const composer = win.getByLabel('Message the coordinator');
    await expect(composer).toBeFocused();
    await expect(composer).toHaveCSS('outline-style', 'solid');

    await expect.poll(() => readSavedSubscriptionIds(dataDir, repoDir)).toEqual({
      lastTeam: backend,
      repoTeam: backend,
    });

    if (withProfile) {
      const settings = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
      expect(settings.lastTeamByRepo[repoDir].implementers).toEqual([
        { backend: 'opencode', maxEffort: 'high', allowFixed: true },
        { backend: 'agy', maxEffort: null },
      ]);
    }

    await win.getByRole('button', { name: /\+ New session/ }).click();
    await expect(win.getByTestId('team-picker-folded')).toBeVisible();

    expect(errors).toEqual([]);
  } finally {
    releaseProfile();
    await electronApp.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
}
