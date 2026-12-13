import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { e2eLaunch, launchE2eApp } from './appEnv.js';
import { writeQuotaStub } from './quotaStub.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function listSessionIds(dataDir: string): string[] {
  const sessionsDir = path.join(dataDir, 'sessions');
  if (!fs.existsSync(sessionsDir)) {
    return [];
  }
  return fs
    .readdirSync(sessionsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(sessionsDir, entry.name, 'session.json')))
    .map((entry) => entry.name);
}

function readOutgoingSetModes(dataDir: string, sessionId: string): string[] {
  const eventsPath = path.join(dataDir, 'sessions', sessionId, 'events.jsonl');
  if (!fs.existsSync(eventsPath)) {
    return [];
  }
  const modes: string[] = [];
  const raw = fs.readFileSync(eventsPath, 'utf8');
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        isRecord(parsed) &&
        parsed.dir === 'out' &&
        parsed.kind === 'session/set_mode' &&
        isRecord(parsed.payload) &&
        isRecord(parsed.payload.params) &&
        typeof parsed.payload.params.modeId === 'string'
      ) {
        modes.push(parsed.payload.params.modeId);
      }
    } catch {
    }
  }
  return modes;
}

test('applies default and selected coordinator modes on session create and switches mode via header chip', async () => {
  const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-mode-e2e-')));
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

  const hello = JSON.parse(fs.readFileSync(
    path.resolve(import.meta.dirname, '../fake-agent/scenarios/hello.json'),
    'utf8',
  )) as { steps: unknown[] };
  hello.steps.push({ expect: 'prompt' }, { crash: { code: 1 } });
  const scenarioPath = path.join(tempRoot, 'mode.json');
  fs.writeFileSync(scenarioPath, JSON.stringify(hello), 'utf8');

  const { env, args } = e2eLaunch(tempRoot, { dataDir });
  env.AI_ORCHESTRATOR_QUOTA_IMPL_BIN = writeQuotaStub(binDir);
  env.AI_ORCHESTRATOR_ROOTS_FILE = rootsFile;
  env.AI_ORCHESTRATOR_FAKE_AGENT = scenarioPath;

  const electronApp = await launchE2eApp({ args, env });

  try {
    const win = await electronApp.firstWindow();
    const errors: string[] = [];
    win.on('pageerror', (err) => errors.push(err.message));

    await expect(win.locator('[data-testid="connection-dot"]')).toHaveAttribute('data-state', 'connected');
    await expect(win.getByRole('heading', { name: 'What should we do?' })).toBeVisible();
    await expect(win.getByLabel('Repository')).toHaveValue(repoDir);

    await win.getByLabel('Coordinator subscription').selectOption('agy');
    const promptBox = win.getByLabel('What should we do?');
    await promptBox.fill('Start default auto session');
    await expect(win.getByRole('button', { name: '⏎ Start' })).toBeEnabled();
    await promptBox.press('Enter');

    await expect(win.getByText('Hello, world!')).toBeVisible();

    let firstSessionId = '';
    await expect
      .poll(() => {
        const ids = listSessionIds(dataDir);
        firstSessionId = ids[0] ?? '';
        return ids.length;
      })
      .toBe(1);

    await expect.poll(() => readOutgoingSetModes(dataDir, firstSessionId)).toEqual(['auto']);

    const firstModeChip = win.getByTestId('mode-chip');
    await expect(firstModeChip).toBeEnabled();
    await expect(firstModeChip).toHaveValue('auto');
    await expect(firstModeChip.locator('option:checked')).toHaveText('Auto');

    await win.getByRole('button', { name: /\+ New session/ }).click();
    await expect(win.getByRole('heading', { name: 'What should we do?' })).toBeVisible();

    const foldedBar = win.getByTestId('team-picker-folded');
    const modeSelect = win.getByLabel('Coordinator mode', { exact: true });
    await expect(foldedBar.or(modeSelect)).toBeVisible();
    if (await foldedBar.isVisible()) {
      await foldedBar.getByRole('button', { name: /Edit team/i }).click();
    }

    await expect(modeSelect).toBeVisible();
    await modeSelect.selectOption({ label: 'Plan' });
    await expect(modeSelect).toHaveValue('plan');

    const secondPromptBox = win.getByLabel('What should we do?');
    await secondPromptBox.fill('Start plan mode session');
    await expect(win.getByRole('button', { name: '⏎ Start' })).toBeEnabled();
    await secondPromptBox.press('Enter');

    await expect(win.getByText('Hello, world!')).toBeVisible();

    let secondSessionId = '';
    await expect
      .poll(() => {
        const ids = listSessionIds(dataDir).filter((id) => id !== firstSessionId);
        secondSessionId = ids[0] ?? '';
        return ids.length;
      })
      .toBe(1);

    await expect.poll(() => readOutgoingSetModes(dataDir, secondSessionId)).toEqual(['plan']);

    const secondModeChip = win.getByTestId('mode-chip');
    await expect(secondModeChip).toBeEnabled();
    await expect(secondModeChip).toHaveValue('plan');

    await secondModeChip.selectOption({ label: 'Accept edits' });

    await expect
      .poll(() => readOutgoingSetModes(dataDir, secondSessionId))
      .toEqual(['plan', 'accept-edits']);
    await expect(secondModeChip).toHaveValue('accept-edits');
    await expect(secondModeChip.locator('option:checked')).toHaveText('Accept edits');
    const liveNotice = win.getByText('Mode set to Accept edits', { exact: true });
    await expect(liveNotice).toBeVisible();

    const messageBox = win.getByRole('textbox', { name: 'Message the coordinator' });
    await messageBox.fill('Disconnect the fake coordinator');
    await messageBox.press('Enter');
    const reconnect = win.locator('main header').getByRole('button', { name: 'Reconnect', exact: true });
    await expect(reconnect).toBeVisible();
    await secondModeChip.selectOption({ label: 'Default' });

    const deferredNotice = win.getByText('Mode will be Default when the session reconnects', { exact: true });
    await expect(deferredNotice).toBeVisible();
    await expect(liveNotice).toBeVisible();
    expect(readOutgoingSetModes(dataDir, secondSessionId)).toEqual(['plan', 'accept-edits']);

    await reconnect.click();
    await expect(reconnect).toHaveCount(0);
    await expect.poll(() => readOutgoingSetModes(dataDir, secondSessionId)).toEqual(['plan', 'accept-edits', 'default']);
    await expect(secondModeChip.locator('option:checked')).toHaveText('Default');
    await expect(deferredNotice).toBeVisible();

    expect(errors).toEqual([]);
  } finally {
    await electronApp.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
