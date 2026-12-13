import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { e2eLaunch, launchE2eApp } from './appEnv.js';
import { writeQuotaStub } from './quotaStub.js';

interface ScenarioStep {
  expect?: 'prompt';
  update?: Record<string, unknown>;
  permission?: {
    toolCall: Record<string, unknown>;
    options: Array<{ optionId: string; name: string; kind: string }>;
  };
  then?: Record<string, ScenarioStep[]>;
  stop?: string;
}

const STAGE_ID = 'st-20261126T100000-abcd';
const LOG_TOKEN = 'sk-test-static-log0123456789abcdef';
const RAW_LOG_CANARY = 'raw-child-output-stage-log-canary';

function copyStageFixture(fixtureDir: string, targetDir: string, repoDir: string): void {
  fs.cpSync(fixtureDir, targetDir, { recursive: true });
  fs.writeFileSync(path.join(targetDir, 'repo'), `${repoDir}\n`, 'utf8');

  const stageSummaryPath = path.join(targetDir, 'summary.json');
  const stageSummary = JSON.parse(fs.readFileSync(stageSummaryPath, 'utf8')) as {
    stage_id: string;
    repo: string;
  };
  stageSummary.stage_id = STAGE_ID;
  stageSummary.repo = repoDir;
  fs.writeFileSync(stageSummaryPath, JSON.stringify(stageSummary, null, 2), 'utf8');

  for (const roundName of ['round-1', 'round-2']) {
    const roundSummaryPath = path.join(targetDir, roundName, 'summary.json');
    const roundSummary = JSON.parse(fs.readFileSync(roundSummaryPath, 'utf8')) as { stage_id: string };
    roundSummary.stage_id = STAGE_ID;
    fs.writeFileSync(roundSummaryPath, JSON.stringify(roundSummary, null, 2), 'utf8');
  }
  fs.writeFileSync(path.join(targetDir, 'round-1/stderr.log'), `First attempt token=${LOG_TOKEN}\n`);
  fs.writeFileSync(path.join(targetDir, 'round-1/child.out'), `${RAW_LOG_CANARY}\n`);
  fs.writeFileSync(path.join(targetDir, 'round-2/stderr.log'), 'Second attempt diagnostic\n');
}

function buildFullFlowScenario(baseScenarioPath: string, destPath: string): void {
  const base = JSON.parse(fs.readFileSync(baseScenarioPath, 'utf8')) as { steps: ScenarioStep[] };
  const steps = base.steps;
  const toolStartSteps = steps.slice(1, 3);
  const completionSteps = steps.slice(3, -1);
  const finalStop = steps[steps.length - 1] ?? { stop: 'end_turn' };

  const composed: { steps: ScenarioStep[] } = {
    steps: [
      { expect: 'prompt' },
      {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Delegating stage to implementer.' },
          messageId: 'msg_fake_intro_1',
        },
      },
      ...toolStartSteps,
      {
        permission: {
          toolCall: {
            toolCallId: 'toolu_fake_impl_stage_1',
            name: 'Bash',
            status: 'pending',
            kind: 'execute',
            title: 'impl run /tmp/p.md --pick opencode:mid:high',
            rawInput: {
              command: 'impl run /tmp/p.md --pick opencode:mid:high',
              description: 'Delegate implementation stage',
            },
          },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
        then: {
          allow: completionSteps,
          deny: [
            {
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'toolu_fake_impl_stage_1',
                status: 'failed',
                rawOutput: 'Permission denied',
              },
            },
          ],
        },
      },
      finalStop,
    ],
  };

  fs.writeFileSync(destPath, JSON.stringify(composed, null, 2), 'utf8');
}

test('runs full flow from new session through streamed reply, permission, stage card rounds, and activity panel', async () => {
  const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-full-flow-e2e-')));
  const dataDir = path.join(tempRoot, 'data');
  const repoDir = path.join(tempRoot, 'demo-repo');
  const binDir = path.join(tempRoot, 'bin');
  const stateRoot = path.join(tempRoot, 'state');
  const rootsFile = path.join(tempRoot, 'roots');

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });

  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo repo\n', 'utf8');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, shell: false });
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, shell: false });
  execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'],
    { cwd: repoDir, shell: false },
  );

  fs.writeFileSync(rootsFile, `${tempRoot}\n`, 'utf8');


  const stageFixture = path.resolve(import.meta.dirname, '../fixtures/stages/quota-then-ok');
  copyStageFixture(stageFixture, path.join(stateRoot, STAGE_ID), repoDir);

  const baseScenario = path.resolve(import.meta.dirname, '../fake-agent/scenarios/impl-stage.json');
  const scenarioPath = path.join(tempRoot, 'full-flow-scenario.json');
  buildFullFlowScenario(baseScenario, scenarioPath);

  const { env, args } = e2eLaunch(tempRoot, { dataDir });
  env.AI_ORCHESTRATOR_ROOTS_FILE = rootsFile;
  env.AI_ORCHESTRATOR_STATE_ROOT = stateRoot;
  env.AI_ORCHESTRATOR_FAKE_AGENT = scenarioPath;
  env.AI_ORCHESTRATOR_QUOTA_IMPL_BIN = writeQuotaStub(binDir);

  const electronApp = await launchE2eApp({ args, env });

  try {
    const win = await electronApp.firstWindow();
    const errors: string[] = [];
    win.on('pageerror', (err) => errors.push(err.message));

    await expect(win.locator('[data-testid="connection-dot"]')).toHaveAttribute('data-state', 'connected');
    await expect(win.getByRole('heading', { name: 'What should we do?' })).toBeVisible();

    const repoSelect = win.getByLabel('Repository');
    await expect(repoSelect).toHaveValue(repoDir);
    await repoSelect.selectOption(repoDir);

    const checkoutSelect = win.getByLabel('Checkout');
    await checkoutSelect.selectOption('current');
    await expect(checkoutSelect).toHaveValue('current');

    const promptBox = win.getByLabel('What should we do?');
    await promptBox.fill('Implement retry logic');
    await expect(win.getByRole('button', { name: '⏎ Start' })).toBeEnabled();
    await promptBox.press('Enter');

    await expect(win.getByText('Delegating stage to implementer.')).toBeVisible();

    const allowBtn = win.getByRole('button', { name: 'Allow', exact: true });
    await expect(allowBtn).toBeVisible();
    await allowBtn.click();

    await expect(win.locator('[data-testid^="permission-card-"]')).toHaveAttribute('data-state', 'selected');
    await expect(win.getByText(`Stage ${STAGE_ID} finished on opencode.`)).toBeVisible();

    const stageCard = win.getByTestId('stage-card-toolu_fake_impl_stage_1');
    await expect(stageCard).toBeVisible();
    await expect(stageCard).toContainText('Implement retry logic');
    await expect(stageCard).toContainText('round 1');
    await expect(stageCard).toContainText('stub1');
    await expect(stageCard).toContainText('quota');
    await expect(stageCard).toContainText('round 2');
    await expect(stageCard).toContainText('stub2');
    await expect(stageCard).toContainText('fallback: stub1 quota -> stub2');

    const stageLogs = stageCard.getByRole('button', { name: 'Logs', exact: true });
    await stageLogs.click();
    const dialog = win.getByRole('dialog', { name: 'Stage log' });
    const round = dialog.getByRole('combobox', { name: 'Round' });
    const log = dialog.getByRole('region', { name: 'Round log output' });
    await expect(round).toHaveValue('2');
    await expect(round).toBeFocused();
    await expect(log).toContainText('Second attempt diagnostic');
    await expect(dialog.getByRole('status')).toHaveText('Log loaded.');
    await round.selectOption('1');
    await expect(log).toContainText('First attempt token=[redacted]');
    await expect(log).not.toContainText(LOG_TOKEN);
    await expect(log).not.toContainText(RAW_LOG_CANARY);
    await expect(log).not.toContainText('Second attempt diagnostic');
    await win.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(stageLogs).toBeFocused();

    const panel = win.getByTestId('session-panel');
    await expect(panel).toContainText('Session Summary');
    await expect(panel).toContainText('Ready for next prompt');
    await expect(panel.getByRole('tab', { name: 'Timeline' })).toBeVisible();
    await expect(panel.getByRole('tab', { name: 'Files · 1' })).toBeVisible();
    await expect(panel.getByRole('tab', { name: 'Protocol' })).toBeVisible();
    await expect(panel).toContainText('Implement retry logic');
    await expect(panel).toContainText('Stub2 · Coder');

    await panel.getByTestId('implementer-branch').getByRole('button', { name: /Stub2/ }).click();
    await expect(panel).toContainText('stub1');
    await expect(panel).toContainText('stub2');
    await expect(panel).toContainText('Attempt 1');
    await expect(panel).toContainText('Attempt 2');

    await panel.getByRole('tab', { name: 'Files · 1' }).click();
    await expect(panel).toContainText('1 file changed');

    await panel.getByRole('tab', { name: 'Protocol' }).click();
    await expect(panel).toContainText('received');

    await panel.getByTestId('cost-footer-toggle').click();
    await expect(panel.getByTestId('cost-drawer')).toBeVisible();

    expect(errors).toEqual([]);
  } finally {
    await electronApp.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
