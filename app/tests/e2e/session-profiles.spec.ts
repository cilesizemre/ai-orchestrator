import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { SessionMeta, Settings, Subscription, Team } from '../../shared/types.js';
import { e2eLaunch, launchE2eApp } from './appEnv.js';
import { writeQuotaStub } from './quotaStub.js';

const personalId = 'codex-personal';
const workId = 'codex-work';

function subscription(id: string, name: string, isDefault: boolean, backend: Subscription['backend'] = 'codex'): Subscription {
  return {
    id, name, isDefault,
    backend,
    enabled: true,
    configDir: null,
    preLaunchCommand: null,
    env: {},
    models: null,
    showQuota: true,
  };
}

async function openSettings(win: Page, tab: string): Promise<void> {
  await win.getByRole('button', { name: 'Settings', exact: true }).click();
  await win.getByRole('tab', { name: tab, exact: true }).click();
}

function profileTrigger(win: Page) {
  return win.getByRole('button', { name: /^Session profile/ });
}

async function chooseProfile(win: Page, group: 'Session Profiles' | 'CLI Profiles', name: string): Promise<void> {
  await profileTrigger(win).click();
  await win.getByRole('group', { name: group, exact: true }).getByText(name, { exact: true }).click();
}

async function addProfile(
  win: Page,
  name: string,
  subscriptionId: string,
  coordinator: Pick<Team['coordinator'], 'model' | 'effort' | 'mode'>,
  inheritChain = true,
): Promise<void> {
  await win.getByRole('button', { name: 'Add session profile' }).click();
  const panel = win.getByRole('tabpanel');
  await panel.getByLabel('Name', { exact: true }).fill(name);
  await panel.getByRole('combobox', { name: 'Coordinator subscription', exact: true }).selectOption(subscriptionId);
  await panel.getByRole('combobox', { name: 'Model', exact: true }).selectOption(coordinator.model);
  await panel.getByRole('combobox', { name: 'Effort', exact: true }).selectOption(coordinator.effort);
  await panel.getByRole('combobox', { name: 'Mode', exact: true }).selectOption(coordinator.mode);
  if (!inheritChain) await panel.getByRole('checkbox', { name: 'Use repository defaults' }).uncheck();
  await panel.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(panel.getByRole('button', { name: `Edit ${name}`, exact: true })).toBeVisible();
}

function readProfiles(dataDir: string): Settings['sessionProfiles'] {
  const settings = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8')) as Settings;
  return settings.sessionProfiles;
}

function readTeams(dataDir: string): Team[] {
  const sessionsDir = path.join(dataDir, 'sessions');
  if (!fs.existsSync(sessionsDir)) return [];
  return fs.readdirSync(sessionsDir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(sessionsDir, entry.name, 'session.json');
    if (!entry.isDirectory() || !fs.existsSync(file)) return [];
    const session = JSON.parse(fs.readFileSync(file, 'utf8')) as SessionMeta;
    return [session.team];
  });
}

test('saves the current team as a profile and launches desktop and CLI profiles from one menu', async ({}, testInfo) => {
  test.setTimeout(60_000);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-session-profiles-')));
  const dataDir = path.join(root, 'data');
  const repoDir = path.join(root, 'demo-repo');
  const launch = e2eLaunch(root, { dataDir });
  const { env, homeDir } = launch;
  let app: ElectronApplication | undefined;
  try {
    fs.mkdirSync(repoDir);
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Session profiles\n');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'], { cwd: repoDir });
    const roots = path.join(root, 'roots');
    fs.writeFileSync(roots, `${root}\n`);
    env.AI_ORCHESTRATOR_ROOTS_FILE = roots;
    env.AI_ORCHESTRATOR_QUOTA_IMPL_BIN = writeQuotaStub(root);
    env.AI_ORCHESTRATOR_FAKE_AGENT = path.resolve(import.meta.dirname, '../fake-agent/scenarios/hello.json');

    const personal = { backend: 'codex', subscriptionId: personalId, model: 'sol', effort: 'high', mode: 'auto' } as const;
    const work = { backend: 'codex', subscriptionId: workId, model: 'astra', effort: 'medium', mode: 'accept-edits' } as const;
    const savedChain: Team['implementers'] = [
      { backend: 'agy', maxEffort: 'medium' },
      { backend: 'opencode', maxEffort: 'high', allowFixed: true },
    ];
    const oneOff: Team = { coordinator: { ...work, effort: 'low' }, implementers: savedChain };
    env.AI_PROFILES_FILE = path.join(homeDir, 'profiles.json');
    fs.writeFileSync(env.AI_PROFILES_FILE, JSON.stringify({
      schema: 1,
      profiles: {
        'Work Codex': { coordinator: 'codex', coordinator_subscription: 'codex', implementor: 'opencode:high+fixed' },
        'Fast Review': { coordinator: 'codex', implementor: 'agy:medium' },
      },
    }), { mode: 0o600 });
    fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({
      lastRepo: repoDir,
      lastTeamByRepo: { [repoDir]: { coordinator: personal, implementers: [{ backend: 'agy', maxEffort: 'low' }] } },
      setupCheckAcknowledged: true,
      subscriptions: [
        subscription(personalId, 'Codex · Personal', true),
        subscription(workId, 'Codex · Work', false),
        subscription('codex', 'Codex · ChatGPT', false),
        subscription('agy', 'Antigravity', true, 'agy'),
        subscription('opencode', 'OpenCode', true, 'opencode'),
      ],
    }));

    app = await launchE2eApp(launch);
    let win = await app.firstWindow();
    await openSettings(win, 'Session Profiles');
    await addProfile(win, 'Personal Codex', personalId, personal);
    await addProfile(win, 'Coordinator Only', personalId, personal, false);
    await addProfile(win, 'Work Draft', workId, work);
    await win.getByRole('button', { name: 'Edit Work Draft', exact: true }).click();
    const profilePanel = win.getByRole('tabpanel');
    await expect(profilePanel.getByRole('combobox', { name: 'Model', exact: true })).toHaveValue(work.model);
    await profilePanel.getByLabel('Name', { exact: true }).fill('Work Codex');
    await profilePanel.getByRole('checkbox', { name: 'Use repository defaults' }).uncheck();
    const add = profilePanel.getByRole('button', { name: /Add implementer/ });
    await add.click();
    await profilePanel.getByRole('button', { name: 'Add opencode', exact: true }).click();
    await profilePanel.getByRole('combobox', { name: 'opencode max effort' }).selectOption('high');
    await profilePanel.getByRole('checkbox', { name: 'Allow fixed-effort models' }).check();
    await add.click();
    await profilePanel.getByRole('button', { name: 'Add agy', exact: true }).click();
    await profilePanel.getByRole('combobox', { name: 'agy max effort' }).selectOption('medium');
    await profilePanel.getByRole('button', { name: 'Move agy up' }).click();
    await profilePanel.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(profilePanel.getByRole('button', { name: 'Edit Work Codex', exact: true })).toBeVisible();
    await win.screenshot({ path: testInfo.outputPath('settings-session-profiles.png') });

    await app.close();
    app = await launchE2eApp(launch);
    win = await app.firstWindow();
    const errors: string[] = [];
    win.on('pageerror', (error) => errors.push(error.message));
    const prompt = win.getByRole('textbox', { name: 'What should we do?' });
    const start = win.getByRole('button', { name: '⏎ Start' });
    const picker = profileTrigger(win);
    const coordinator = win.getByRole('combobox', { name: 'Coordinator subscription', exact: true });
    const effort = win.getByRole('combobox', { name: 'Coordinator effort', exact: true });
    const foldSummary = win.getByTestId('team-picker-folded');
    await expect(win.getByRole('combobox', { name: 'Repository', exact: true })).toHaveValue(repoDir);
    await expect(coordinator).toHaveValue(personalId);
    await expect(win.getByRole('textbox', { name: 'Named profile' })).toHaveCount(0);
    await picker.click();
    const desktopProfiles = win.getByRole('group', { name: 'Session Profiles', exact: true });
    const cliProfiles = win.getByRole('group', { name: 'CLI Profiles', exact: true });
    await expect(desktopProfiles.getByRole('button', { name: 'Personal Codex' })).toBeVisible();
    await expect(desktopProfiles.getByRole('button', { name: 'Work Codex' })).toBeVisible();
    await expect(cliProfiles.getByRole('button', { name: 'Fast Review' })).toBeVisible();
    await win.screenshot({ path: testInfo.outputPath('unified-profile-menu.png') });
    await cliProfiles.getByRole('button', { name: 'Work Codex' }).click();
    await expect(coordinator).toHaveValue('codex');
    await expect(win.getByRole('combobox', { name: 'opencode max effort' })).toHaveValue('high');
    await expect(win.getByTestId('implementer-row-agy')).toHaveCount(0);

    await chooseProfile(win, 'Session Profiles', 'Coordinator Only');
    await expect(coordinator).toHaveValue(personalId);
    await expect(win.getByTestId('implementer-row-agy')).toHaveCount(0);
    await expect(win.getByTestId('implementer-row-opencode')).toHaveCount(0);
    await chooseProfile(win, 'Session Profiles', 'Work Codex');
    await expect(coordinator).toHaveValue(workId);
    await expect(win.getByRole('combobox', { name: 'Coordinator model' })).toHaveValue(work.model);
    await expect(effort).toHaveValue(work.effort);
    await expect(win.getByRole('combobox', { name: 'agy max effort' })).toHaveValue('medium');
    await expect(win.getByTestId('implementer-row-opencode').getByRole('checkbox', { name: 'Allow fixed-effort models' })).toBeChecked();
    await expect(win.getByTestId('cli-command')).toContainText('--implementor agy:medium,opencode:high+fixed');
    await expect(win.getByRole('combobox', { name: 'Coordinator mode', exact: true })).toHaveValue(work.mode);
    const draftPrompt = 'Exercise a one-off change';
    const worktreeSlug = win.getByRole('textbox', { name: 'Worktree slug' });
    await prompt.fill(draftPrompt);
    await worktreeSlug.fill('profile-draft-test');
    await effort.selectOption('low');
    const agyEffort = win.getByRole('combobox', { name: 'agy max effort' });
    await agyEffort.selectOption('low');
    await expect(start).toBeEnabled();
    const saveProfileAction = win.getByRole('button', { name: 'Save as session profile…', exact: true });
    const saveProfileDialog = win.getByRole('dialog', { name: 'Save as session profile', exact: true });
    const profileName = saveProfileDialog.getByRole('textbox', { name: 'Profile name' });
    await saveProfileAction.click();
    await expect(profileName).toBeFocused();
    await expect(saveProfileDialog.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
    await profileName.press('Escape');
    await expect(saveProfileDialog).toHaveCount(0);
    await expect(prompt).toHaveValue(draftPrompt);
    await expect(picker).toContainText('Work Codex');

    await saveProfileAction.click();
    await profileName.fill('Work Codex');
    await profileName.press('Enter');
    await expect(saveProfileDialog.getByRole('alert')).toContainText('already exists');
    expect(readTeams(dataDir)).toEqual([]);
    await profileName.fill('  Work from draft  ');
    await win.screenshot({ path: testInfo.outputPath('quick-save-profile.png') });
    await profileName.press('Enter');
    await expect(saveProfileDialog).toHaveCount(0);
    await expect(picker).toContainText('Work from draft');
    await expect(prompt).toHaveValue(draftPrompt);
    await expect(worktreeSlug).toHaveValue('profile-draft-test');
    await expect(win.getByRole('combobox', { name: 'Repository', exact: true })).toHaveValue(repoDir);
    await expect(coordinator).toHaveValue(workId);
    await expect(effort).toHaveValue('low');
    await expect(agyEffort).toHaveValue('low');
    await expect(start).toBeEnabled();
    expect(readTeams(dataDir)).toEqual([]);

    const profiles = Object.values(readProfiles(dataDir));
    expect(profiles.find(({ name }) => name === 'Work Codex')).toMatchObject({ coordinator: work, implementers: savedChain });
    expect(profiles.find(({ name }) => name === 'Work from draft')).toEqual({
      name: 'Work from draft',
      coordinator: oneOff.coordinator,
      implementers: [{ backend: 'agy', maxEffort: 'low' }, savedChain[1]],
    });

    await chooseProfile(win, 'Session Profiles', 'Personal Codex');
    await expect(coordinator).toHaveValue(personalId);
    await expect(win.getByRole('combobox', { name: 'agy max effort' })).toHaveValue('low');
    await chooseProfile(win, 'Session Profiles', 'Work Codex');
    await expect(effort).toHaveValue(work.effort);
    await expect(win.getByRole('combobox', { name: 'agy max effort' })).toHaveValue('medium');
    await win.getByRole('button', { name: /Fold/ }).click();
    await expect(foldSummary).toContainText('Codex · Work · astra · medium · Workspace access');
    await expect(foldSummary).toContainText('From the session profile');
    await saveProfileAction.click();
    await expect(saveProfileDialog).toBeVisible();
    await saveProfileDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(saveProfileDialog).toHaveCount(0);
    const terminalPreview = win.getByText('Terminal preview', { exact: true });
    const terminalCommand = win.getByTestId('cli-command');
    await expect(terminalCommand).toBeHidden();
    await terminalPreview.click();
    await expect(terminalCommand).toBeVisible();
    await expect(terminalCommand).toContainText('--implementor agy:medium,opencode:high+fixed');
    await terminalPreview.click();
    await win.screenshot({ path: testInfo.outputPath('new-session-work-codex.png') });
    await win.getByRole('button', { name: /Edit team/ }).click();
    await effort.selectOption(oneOff.coordinator.effort);
    await start.click();
    await expect(win.getByText('Hello, world!')).toBeVisible();
    await expect(win.getByTestId('coordinator-pill')).toHaveText('Codex · Work · astra · low');
    await expect.poll(() => readTeams(dataDir)).toEqual([oneOff]);

    await win.getByRole('button', { name: /\+ New session/ }).click();
    await expect(picker).toContainText('Manual');
    await expect(foldSummary).toContainText('Codex · Work · astra · low');

    await openSettings(win, 'Subscriptions');
    const openCodeEnabled = win.getByRole('switch', { name: 'OpenCode enabled', exact: true });
    await openCodeEnabled.press('Space');
    await expect(openCodeEnabled).not.toBeChecked();
    await win.getByRole('button', { name: 'Close', exact: true }).click();
    await chooseProfile(win, 'Session Profiles', 'Work Codex');
    await prompt.fill('Do not launch with an unavailable implementer');
    await expect(win.getByText(/opencode.*(enable|unavailable|disabled)/i)).toBeVisible();
    await expect(start).toBeDisabled();
    await prompt.press('Enter');
    expect(readTeams(dataDir)).toEqual([oneOff]);

    await openSettings(win, 'Subscriptions');
    await openCodeEnabled.press('Space');
    await expect(openCodeEnabled).toBeChecked();
    await win.getByRole('button', { name: 'Edit Codex · Work', exact: true }).click();
    const subscriptionForm = win.getByRole('form', { name: 'Edit subscription' });
    await subscriptionForm.getByLabel('Name', { exact: true }).fill('Codex · Company');
    await subscriptionForm.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(win.getByRole('button', { name: 'Edit Codex · Company', exact: true })).toBeVisible();
    await win.getByRole('button', { name: 'Close', exact: true }).click();
    await chooseProfile(win, 'Session Profiles', 'Work Codex');
    await expect(foldSummary).toContainText('Codex · Company · astra · medium');

    await openSettings(win, 'Subscriptions');
    await win.getByRole('button', { name: 'Edit Codex · Company', exact: true }).click();
    await subscriptionForm.getByRole('checkbox', { name: 'All models' }).uncheck();
    await subscriptionForm.getByRole('checkbox', { name: 'astra', exact: true }).uncheck();
    await subscriptionForm.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(subscriptionForm).toHaveCount(0);
    await win.getByRole('button', { name: 'Close', exact: true }).click();
    await chooseProfile(win, 'Session Profiles', 'Work Codex');
    await prompt.fill('Do not start with a substituted model');
    await expect(win.getByText(/astra.*(unavailable|no longer available|isn.t available)/i)).toBeVisible();
    await expect(start).toBeDisabled();
    await prompt.press('Enter');
    expect(readTeams(dataDir)).toEqual([oneOff]);

    await win.getByRole('link', { name: 'Open Session Profiles' }).click();
    await expect(win.getByRole('tab', { name: 'Session Profiles' })).toHaveAttribute('aria-selected', 'true');
    await win.getByRole('button', { name: 'Edit Work Codex', exact: true }).click();
    await win.getByRole('combobox', { name: 'Model', exact: true }).selectOption('sol');
    await win.getByRole('tabpanel').getByRole('button', { name: 'Save', exact: true }).click();
    await expect(win.getByRole('button', { name: 'Edit Work Codex', exact: true })).toBeVisible();
    await win.getByRole('button', { name: 'Close', exact: true }).click();
    await chooseProfile(win, 'Session Profiles', 'Work Codex');
    await expect(foldSummary).toContainText('Codex · Company · sol · medium');

    await openSettings(win, 'Subscriptions');
    const enabled = win.getByRole('switch', { name: 'Codex · Company enabled' });
    await enabled.press('Space');
    await expect(enabled).not.toBeChecked();
    await win.getByRole('button', { name: 'Close', exact: true }).click();

    await chooseProfile(win, 'Session Profiles', 'Work Codex');
    await prompt.fill('Do not switch away from a disabled account');
    await expect(win.getByText(/Codex · Company.*disabled/i)).toBeVisible();
    await expect(start).toBeDisabled();
    await prompt.press('Enter');
    expect(readTeams(dataDir)).toEqual([oneOff]);
    await chooseProfile(win, 'Session Profiles', 'Personal Codex');
    await expect(foldSummary).toContainText('Codex · Personal · sol · high');
    await expect(start).toBeEnabled();

    await openSettings(win, 'Subscriptions');
    await win.getByRole('button', { name: 'Delete Codex · Personal', exact: true }).click();
    await win.getByRole('dialog', { name: 'Delete subscription?' }).getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(win.getByRole('button', { name: 'Edit Codex · Personal', exact: true })).toHaveCount(0);
    await win.getByRole('button', { name: 'Close', exact: true }).click();
    await chooseProfile(win, 'Session Profiles', 'Personal Codex');
    await prompt.fill('Do not switch away from a removed account');
    await expect(win.getByText(/coordinator subscription.*(unavailable|deleted|missing|no longer exists)/i)).toBeVisible();
    await expect(start).toBeDisabled();
    await prompt.press('Enter');
    expect(readTeams(dataDir)).toEqual([oneOff]);

    await openSettings(win, 'Session Profiles');
    await win.getByRole('button', { name: 'Delete Personal Codex', exact: true }).click();
    await win.getByRole('dialog', { name: 'Delete session profile?' }).getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(win.getByRole('button', { name: 'Edit Personal Codex', exact: true })).toHaveCount(0);
    await win.getByRole('button', { name: 'Close', exact: true }).click();
    await picker.click();
    await expect(desktopProfiles.getByRole('button', { name: 'Personal Codex' })).toHaveCount(0);
    await cliProfiles.getByRole('button', { name: 'Work Codex', exact: true }).click();
    await expect(foldSummary).toContainText('Codex · ChatGPT');
    await expect(foldSummary).toContainText('From the CLI profile');
    await prompt.fill('Launch the CLI profile from the unified menu');
    await start.click();
    await expect(win.getByText('Hello, world!')).toBeVisible();
    await expect.poll(() => readTeams(dataDir)).toEqual(expect.arrayContaining([
      oneOff,
      expect.objectContaining({
        coordinator: expect.objectContaining({ backend: 'codex', subscriptionId: 'codex' }),
        implementers: [{ backend: 'opencode', maxEffort: 'high', allowFixed: true }],
      }),
    ]));
    expect(errors).toEqual([]);
  } finally {
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
