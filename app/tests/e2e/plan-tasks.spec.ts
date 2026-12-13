import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { e2eLaunch, launchE2eApp, type E2eLaunch } from './appEnv.js';
import { writeQuotaStub } from './quotaStub.js';

const PARSER_STAGE = 'st-plan.parser';
const WIRING_STAGE = 'st-plan.parser-review';
const STAGE_TITLE = 'Shared implementation';
const PARSER_TOOL = 'parser-implementation';

function makeRepo(dir: string, env: E2eLaunch['env']): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Demo repo\n', 'utf8');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env, stdio: 'pipe' });
  git('init', '-b', 'main');
  git('add', 'README.md');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-m', 'init');
}

function writePlanAtomic(planPath: string, docsDone: boolean): void {
  const plan = {
    schema: 1,
    tasks: [
      { id: '1', title: 'Parser', done: false },
      { id: '2', title: 'UI wiring', done: false },
      { id: '3', title: 'Documentation', done: docsDone },
    ],
    updated_at: new Date().toISOString(),
  };
  const tmpPath = `${planPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(plan), 'utf8');
  fs.renameSync(tmpPath, planPath);
}

function installStage(stateRoot: string, repo: string, kind: 'published' | 'kept', id: string, task: string): void {
  const fixture = path.resolve(import.meta.dirname, '../fixtures/stages', kind);
  const stageDir = path.join(stateRoot, id);
  const roundDir = path.join(stageDir, 'round-1');
  fs.mkdirSync(roundDir, { recursive: true });
  fs.writeFileSync(path.join(stageDir, 'repo'), repo + '\n');
  fs.writeFileSync(path.join(roundDir, 'prompt.md'), `# ${STAGE_TITLE}\n`);
  fs.copyFileSync(path.join(fixture, 'round-1', 'changes.patch'), path.join(roundDir, 'changes.patch'));
  if (kind === 'published') fs.copyFileSync(path.join(fixture, 'changes.patch'), path.join(stageDir, 'changes.patch'));
  const stage = JSON.parse(fs.readFileSync(path.join(fixture, 'summary.json'), 'utf8'));
  const round = JSON.parse(fs.readFileSync(path.join(fixture, 'round-1', 'summary.json'), 'utf8'));
  fs.writeFileSync(path.join(roundDir, 'summary.json'), JSON.stringify({ ...round, stage_id: id }));
  fs.writeFileSync(path.join(stageDir, 'summary.json'), JSON.stringify({ ...stage, stage_id: id, repo, task }));
}

test('opens the live plan and jumps to exact stage cards before and after a reload', async ({}, testInfo) => {
  const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-plan-e2e-')));
  const dataDir = path.join(tempRoot, 'data');
  const repoDir = path.join(tempRoot, 'demo-repo');
  const binDir = path.join(tempRoot, 'bin');
  const rootsFile = path.join(tempRoot, 'roots');
  const scenarioPath = path.join(tempRoot, 'scenario.json');
  let electronApp: Awaited<ReturnType<typeof launchE2eApp>> | undefined;

  try {
    const launch = e2eLaunch(tempRoot, { dataDir });
    const { env, stateRoot } = launch;
    makeRepo(repoDir, env);
    installStage(stateRoot, repoDir, 'published', PARSER_STAGE, '1');
    installStage(stateRoot, repoDir, 'kept', WIRING_STAGE, '2');
    fs.writeFileSync(rootsFile, `${tempRoot}\n`);
    env.AI_ORCHESTRATOR_ROOTS_FILE = rootsFile;
    env.AI_ORCHESTRATOR_FAKE_AGENT = scenarioPath;
    env.AI_ORCHESTRATOR_QUOTA_IMPL_BIN = writeQuotaStub(binDir);
    fs.writeFileSync(scenarioPath, JSON.stringify({
      steps: [
        { expect: 'prompt' },
        { update: {
          sessionUpdate: 'tool_call', toolCallId: PARSER_TOOL,
          title: 'Implement parser', kind: 'execute', status: 'completed',
          rawInput: { command: 'impl run /tmp/parser.md --task 1' },
          rawOutput: `stage_id: ${PARSER_STAGE}\nstatus: ok`,
        } },
        { update: {
          sessionUpdate: 'tool_call', toolCallId: 'read-stage',
          title: 'Read workspace status', kind: 'execute', status: 'completed',
          rawInput: { command: `impl status ${WIRING_STAGE}` },
          rawOutput: `stage_id: ${WIRING_STAGE}\nstatus: kept`,
        } },
        { update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: [
              ...Array.from({ length: 35 }, (_, i) => `Progress update ${i + 1}`),
              'Completed the plan review.',
            ].join('\n\n'),
          },
        } },
        { stop: 'end_turn' },
      ],
    }));
    electronApp = await launchE2eApp(launch);
    const win = await electronApp.firstWindow();
    const errors: string[] = [];
    win.on('pageerror', (err) => errors.push(err.message));

    await expect(win.locator('[data-testid="connection-dot"]')).toHaveAttribute('data-state', 'connected');
    await expect(win.getByLabel('Repository')).toHaveValue(repoDir);
    await win.getByLabel('Checkout').selectOption('current');

    const promptBox = win.getByLabel('What should we do?');
    await promptBox.fill('Plan three tasks');
    await expect(win.getByRole('button', { name: '⏎ Start' })).toBeEnabled();
    await promptBox.press('Enter');
    await expect(win.getByText('Completed the plan review.')).toBeInViewport();

    const sessionItem = win.locator('[data-session-id]').first();
    await expect(sessionItem.getByTestId('session-dot')).toHaveAttribute('data-status', 'idle');
    const sessionId = await sessionItem.getAttribute('data-session-id');
    expect(sessionId).toBeTruthy();
    const planPath = path.join(dataDir, 'sessions', sessionId!, 'plan.json');

    const tasksTile = win.getByTestId('tile-tasks');
    const planTab = win.getByRole('tab', { name: 'Plan' });
    const plan = win.getByRole('tabpanel', { name: 'Plan' });
    const rows = plan.getByRole('list', { name: 'Plan tasks' }).locator(':scope > li');
    const parserLink = plan.getByRole('button', { name: `${STAGE_TITLE} ${PARSER_STAGE} Applied`, exact: true });
    const wiringLink = plan.getByRole('button', { name: `${STAGE_TITLE} ${WIRING_STAGE} Kept for review`, exact: true });
    const parserCard = win.getByTestId(`stage-card-${PARSER_TOOL}`);
    const wiringCard = win.getByTestId(`stage-card-record-${WIRING_STAGE}`);

    await tasksTile.press('Enter');
    await expect(planTab).toBeFocused();
    await expect(plan.getByText('No plan tasks yet.')).toBeVisible();
    await expect(tasksTile).toContainText('2 stages');
    await expect(plan.getByRole('list', { name: 'Session stages' }).getByRole('button')).toHaveCount(2);

    writePlanAtomic(planPath, false);
    await expect(tasksTile).toContainText('1 / 3 done');
    await expect(rows).toHaveCount(3);
    await expect(plan.getByRole('list', { name: 'Session stages' })).toHaveCount(0);
    await expect(rows.nth(0).getByText('Done', { exact: true })).toBeVisible();
    await expect(rows.nth(1)).toContainText('Kept for review');
    await expect(rows.nth(2)).toContainText('Pending');
    await win.screenshot({ path: testInfo.outputPath('plan-tasks.png') });

    await expect(parserCard).not.toBeInViewport();
    await parserLink.press('Enter');
    await expect(parserCard).toHaveAttribute('data-stage-id', PARSER_STAGE);
    await expect(parserCard).toBeFocused();
    await expect(parserCard).toBeInViewport();
    await parserCard.getByRole('button', { name: 'View diff' }).click();
    await expect(win.getByTestId('diff-panel')).toBeVisible();

    await expect(wiringCard).toHaveCount(0);
    await wiringLink.click();
    await expect(wiringCard).toBeFocused();
    await expect(wiringCard).toBeInViewport();
    await expect(wiringCard.getByRole('button', { name: 'Show changes' })).toBeVisible();
    await expect(win.getByTestId('diff-panel')).toHaveCount(0);
    await parserLink.click();
    await expect(parserCard).toBeFocused();
    await expect(parserCard).toBeInViewport();

    writePlanAtomic(planPath, true);
    await expect(tasksTile).toContainText('2 / 3 done');
    await expect(rows.nth(2).getByText('Done', { exact: true })).toBeVisible();
    await expect(parserCard).toBeFocused();

    await win.reload();
    await expect(win.locator('[data-testid="connection-dot"]')).toHaveAttribute('data-state', 'connected');
    await win.locator(`[data-session-id="${sessionId}"]`).click();
    await expect(tasksTile).toContainText('2 / 3 done');
    await tasksTile.click();
    await expect(rows.nth(2).getByText('Done', { exact: true })).toBeVisible();
    await wiringLink.click();
    await expect(wiringCard).toBeFocused();

    expect(errors).toEqual([]);
  } finally {
    await electronApp?.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
