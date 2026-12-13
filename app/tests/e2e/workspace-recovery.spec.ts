import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { AI_HOME, e2eLaunch, launchE2eApp, type E2eLaunch } from './appEnv.js';
import { writeQuotaStub } from './quotaStub.js';

const TOOL_ID = 'kept-workspace-tool';
const README = '# Original checkout\n';
const CONCURRENT_EDIT = 'Concurrent checkout edit\n';

function makeKeptWorkspace(root: string, checkout: string, launch: E2eLaunch): string {
  fs.mkdirSync(checkout);
  const readme = path.join(checkout, 'README.md');
  fs.writeFileSync(readme, README);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: checkout, env: launch.env, stdio: 'pipe' });
  git('init', '-b', 'main');
  git('add', 'README.md');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', 'commit', '-m', 'init');

  const adapterDir = path.join(root, 'adapters');
  const testTmp = path.join(root, 'cli-tmp');
  fs.mkdirSync(adapterDir);
  fs.mkdirSync(testTmp);
  fs.copyFileSync(path.join(AI_HOME, 'tests', 'stub-adapter.sh'), path.join(adapterDir, 'stub.sh'));
  const prompt = path.join(root, 'implementation.md');
  fs.writeFileSync(prompt, '# Add recovery evidence\n');
  const cliEnv = Object.fromEntries(Object.entries(launch.env)
    .filter(([key]) => key !== 'AI_COORDINATOR' && key !== 'AI_IMPL_LIMITS' && !key.startsWith('STUB_')));
  const cli = spawnSync(path.join(AI_HOME, 'bin', 'impl'), ['run', prompt, '--repo', checkout, '--pick', 'stub:x:high'], {
    env: {
      ...cliEnv,
      AI_IMPL_CHAIN: 'stub',
      IMPL_ADAPTER_DIR: adapterDir,
      TEST_TMP: testTmp,
      RECOVERY_README: readme,
      STUB_WRITES: 'README.md=Published by recovery;src/recovery.ts=export const recovery = true;',
      STUB_RUN: 'printf "Concurrent checkout edit\\n" > "$RECOVERY_README"',
    },
    encoding: 'utf8',
    timeout: 20_000,
  });
  expect(cli.status, cli.stdout + cli.stderr).toBe(9);
  const id = cli.stdout.match(/^stage_id: (\S+)$/m)?.[1];
  expect(id).toBeTruthy();
  expect(fs.existsSync(path.join(launch.stateRoot, id!, 'checkout'))).toBe(true);
  expect(fs.readFileSync(readme, 'utf8')).toBe(CONCURRENT_EDIT);
  return id!;
}

for (const action of ['Publish', 'Discard'] as const) {
  test(`${action.toLowerCase()} resolves a genuine kept workspace in Electron`, async () => {
    test.setTimeout(60_000);
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-recovery-e2e-')));
    const projects = path.join(root, 'projects');
    fs.mkdirSync(projects);
    const checkout = path.join(projects, 'recovery repo');
    const launch = e2eLaunch(root, { dataDir: path.join(root, 'data') });
    const rootsFile = path.join(root, 'roots');
    fs.writeFileSync(rootsFile, projects + '\n');
    launch.env.AI_ORCHESTRATOR_ROOTS_FILE = rootsFile;
    launch.env.AI_ORCHESTRATOR_QUOTA_IMPL_BIN = writeQuotaStub(root);
    const scenario = path.join(root, 'scenario.json');
    launch.env.AI_ORCHESTRATOR_FAKE_AGENT = scenario;
    let app: Awaited<ReturnType<typeof launchE2eApp>> | null = null;

    try {
      const stageId = makeKeptWorkspace(root, checkout, launch);
      const stageDir = path.join(launch.stateRoot, stageId);
      fs.writeFileSync(scenario, JSON.stringify({
        steps: [
          { expect: 'prompt' },
          { update: {
            sessionUpdate: 'tool_call', toolCallId: TOOL_ID,
            title: 'Delegate recovery test stage', kind: 'execute', status: 'in_progress',
            rawInput: { command: 'impl run /tmp/implementation.md --pick stub:x:high' },
          } },
          { update: {
            sessionUpdate: 'tool_call_update', toolCallId: TOOL_ID, status: 'completed',
            rawOutput: `stage_id: ${stageId}\nstatus: kept\nreason: workspace_kept\n`,
          } },
          { stop: 'end_turn' },
        ],
      }));

      app = await launchE2eApp(launch);
      const win = await app.firstWindow();
      await expect(win.getByTestId('connection-dot')).toHaveAttribute('data-state', 'connected');
      await expect(win.getByLabel('Repository')).toHaveValue(checkout);
      await win.getByLabel('Checkout').selectOption('current');
      const prompt = win.getByLabel('What should we do?');
      await prompt.fill('Prepare a round for workspace recovery');
      await expect(win.getByRole('button', { name: '⏎ Start' })).toBeEnabled();
      await prompt.press('Enter');
      const card = win.getByTestId(`stage-card-${TOOL_ID}`);
      await expect(card.getByText('Kept for review', { exact: true })).toBeVisible();
      await expect(card.getByText('Failed', { exact: true })).toHaveCount(0);

      await card.getByRole('button', { name: 'Show changes' }).click();
      const inspection = card.getByRole('region', { name: 'Kept workspace changes' });
      await expect(inspection.getByRole('heading', { name: 'Changed paths' })).toBeVisible();
      await expect(inspection.getByRole('heading', { name: 'Recorded conflicts' })).toBeVisible();
      await expect(inspection.getByText(/src\/recovery.ts \(new\)/).first()).toBeVisible();
      await expect(inspection.getByText('Recorded diff for round 1')).toBeVisible();
      await expect(inspection.getByText(/\+Published by recovery/)).toBeVisible();

      const clickAction = async () => {
        await card.getByRole('button', { name: action, exact: true }).click();
        const confirmation = win.getByRole('dialog', { name: `${action} kept workspace?` });
        await expect(confirmation.getByText(checkout)).toBeVisible();
        return confirmation;
      };
      await (await clickAction()).getByRole('button', { name: 'Cancel' }).click();
      expect(fs.existsSync(path.join(stageDir, 'checkout'))).toBe(true);

      if (action === 'Publish') {
        await (await clickAction()).getByRole('button', { name: 'Publish workspace' }).click();
        await expect(card.getByRole('alert')).toContainText('exit 9');
        await expect(card.getByText(/the repo changed during the round/).last()).toBeVisible();
        await expect(card.getByText('Kept for review', { exact: true })).toBeVisible();
        expect(fs.readFileSync(path.join(checkout, 'README.md'), 'utf8')).toBe(CONCURRENT_EDIT);
        fs.writeFileSync(path.join(checkout, 'README.md'), README);
      }

      await (await clickAction()).getByRole('button', { name: `${action} workspace` }).click();
      const disposition = action === 'Publish' ? 'published' : 'discarded';
      await expect(card.getByText(action === 'Publish' ? 'Applied' : 'Discarded', { exact: true })).toBeVisible();
      await expect(card.getByRole('button', { name: 'Show changes' })).toHaveCount(0);
      expect(fs.readFileSync(path.join(stageDir, 'round-1', 'disposition'), 'utf8').trim()).toBe(disposition);
      expect(fs.existsSync(path.join(stageDir, 'checkout'))).toBe(false);
      expect(fs.readFileSync(path.join(checkout, 'README.md'), 'utf8')).toBe(
        action === 'Publish' ? 'Published by recovery\n' : CONCURRENT_EDIT,
      );
      expect(fs.existsSync(path.join(checkout, 'src', 'recovery.ts'))).toBe(action === 'Publish');

      const panel = win.getByTestId('session-panel');
      await panel.getByRole('tab', { name: /^Files/ }).click();
      await expect(panel.getByText('src/recovery.ts', { exact: true })).toBeVisible();
      await expect(panel.getByText(action === 'Publish' ? 'Applied' : 'Not applied · Discarded', { exact: true })).toBeVisible();
    } finally {
      await app?.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}
