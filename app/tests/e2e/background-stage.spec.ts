import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { e2eLaunch, launchE2eApp } from './appEnv.js';
import { writeQuotaStub } from './quotaStub.js';

const STAGE_ID = 'st-background-test';
const TOOL_ID = 'background-implementation';
const STAGE_TITLE = 'Add greeting helper';
const BACKGROUND_MESSAGE = 'The stage started in the background.';
const SYNTHETIC_TOKEN = `sk-test-live-log${'01234567'.repeat(2)}`;

function installRunningStage(stateRoot: string, tempRoot: string, repo: string) {
  const fixture = path.resolve(import.meta.dirname, '../fixtures/stages/published');
  const pending = path.join(tempRoot, 'new-stage');
  const stageDir = path.join(stateRoot, STAGE_ID);
  const lockDir = path.join(repo, '.git/ai-impl.lock');
  fs.mkdirSync(path.join(pending, 'round-1'), { recursive: true });
  fs.writeFileSync(path.join(pending, 'repo'), repo + '\n');
  for (const file of ['changes.patch', 'round-1/prompt.md', 'round-1/changes.patch']) {
    fs.copyFileSync(path.join(fixture, file), path.join(pending, file));
  }
  const round = JSON.parse(fs.readFileSync(path.join(fixture, 'round-1/summary.json'), 'utf8'));
  const stage = JSON.parse(fs.readFileSync(path.join(fixture, 'summary.json'), 'utf8'));
  fs.writeFileSync(path.join(pending, 'round-1/backend'), `${round.backend}\n`);
  fs.writeFileSync(path.join(pending, 'round-1/started_at'), new Date().toISOString() + '\n');
  fs.writeFileSync(path.join(pending, 'round-1/stderr.log'), 'Initial live diagnostic\n');
  fs.mkdirSync(lockDir);
  // The CLI recognizes this test process as the active round's lock owner.
  fs.writeFileSync(path.join(lockDir, 'owner'), `pid ${process.pid}\ncommand run\nstage ${STAGE_ID}\n`);
  fs.renameSync(pending, stageDir);
  return {
    append: (line: string) => fs.appendFileSync(path.join(stageDir, 'round-1/stderr.log'), line + '\n'),
    finish: () => {
      fs.writeFileSync(path.join(stageDir, 'round-1/summary.json'), JSON.stringify({ ...round, stage_id: STAGE_ID }));
      fs.writeFileSync(path.join(stageDir, 'round-1/outcome'), 'ok\n');
      fs.writeFileSync(path.join(stageDir, 'summary.json'), JSON.stringify({ ...stage, stage_id: STAGE_ID, repo }));
      fs.rmSync(lockDir, { recursive: true });
    },
  };
}

test('shows a stage created after its background tool ends and restores the link after restart', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-background-e2e-')));
  const repo = path.join(root, 'repo');
  const rootsFile = path.join(root, 'roots');
  const scenarioFile = path.join(root, 'scenario.json');
  const binDir = path.join(root, 'bin');
  const launch = e2eLaunch(root, { dataDir: path.join(root, 'data') });
  const { env, stateRoot } = launch;
  let app: Awaited<ReturnType<typeof launchE2eApp>> | null = null;

  try {
    fs.mkdirSync(repo);
    fs.mkdirSync(binDir);
    fs.writeFileSync(path.join(repo, 'README'), 'fixture repository\n');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env, stdio: 'pipe' });
    git('init', '-b', 'main');
    git('add', 'README');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', 'commit', '-m', 'init');
    fs.writeFileSync(rootsFile, root + '\n');

    env.AI_ORCHESTRATOR_ROOTS_FILE = rootsFile;
    env.AI_ORCHESTRATOR_FAKE_AGENT = scenarioFile;
    env.AI_ORCHESTRATOR_QUOTA_IMPL_BIN = writeQuotaStub(binDir);
    fs.writeFileSync(scenarioFile, JSON.stringify({
      steps: [
        { expect: 'prompt' },
        { update: {
          sessionUpdate: 'tool_call',
          toolCallId: TOOL_ID,
          title: 'Delegate a stage',
          kind: 'execute',
          status: 'in_progress',
          rawInput: { command: 'impl run /tmp/prompt.md --pick opencode:mid:high' },
        } },
        { update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: TOOL_ID,
          status: 'completed',
          rawOutput: 'Command running in background',
        } },
        { update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: BACKGROUND_MESSAGE },
        } },
        { stop: 'end_turn' },
      ],
    }));

    app = await launchE2eApp(launch);
    let win = await app.firstWindow();
    await expect(win.getByTestId('connection-dot')).toHaveAttribute('data-state', 'connected');
    await expect(win.getByLabel('Repository')).toHaveValue(repo);
    await win.getByLabel('Checkout').selectOption('current');
    const prompt = win.getByLabel('What should we do?');
    await prompt.fill('Implement in the background');
    await expect(win.getByRole('button', { name: '⏎ Start' })).toBeEnabled();
    await prompt.press('Enter');
    await expect(win.getByText(BACKGROUND_MESSAGE)).toBeVisible();
    await expect(win.getByTestId(`stage-card-${TOOL_ID}`)).toBeVisible();
    expect(fs.readdirSync(stateRoot)).toEqual([]);

    const running = installRunningStage(stateRoot, root, repo);
    const card = win.getByTestId(`stage-card-${TOOL_ID}`);
    await expect(card).toContainText(STAGE_TITLE, { timeout: 10_000 });
    await expect(card).toContainText('round 1');
    await card.getByRole('button', { name: 'Logs', exact: true }).click();
    const dialog = win.getByRole('dialog', { name: 'Stage log' });
    const output = dialog.getByRole('region', { name: 'Round log output' });
    await expect(output).toContainText('Initial live diagnostic');
    await expect(output).toContainText('following round 1; stops when the round ends');
    await expect(dialog.getByRole('status')).toHaveText('Following round 1…');
    running.append(`Late live diagnostic token=${SYNTHETIC_TOKEN}`);
    await expect(output).toContainText('Late live diagnostic token=[redacted]');
    await expect(output).not.toContainText(SYNTHETIC_TOKEN);
    running.finish();
    await expect(output).toContainText('round 1 ended with status: ok');
    await expect(dialog.getByRole('status')).toHaveText('Log loaded.');
    await dialog.getByRole('button', { name: 'Close' }).click();
    const sessionHash = new URL(win.url()).hash;
    expect(sessionHash).toMatch(/^#\/session\//);
    await app.close();

    app = await launchE2eApp(launch);
    win = await app.firstWindow();
    await expect(win.getByTestId('connection-dot')).toHaveAttribute('data-state', 'connected');
    await win.evaluate((hash) => { window.location.hash = hash; }, sessionHash);
    await expect(win.getByTestId(`stage-card-${TOOL_ID}`)).toContainText(STAGE_TITLE);
    await expect(win.getByTestId(`stage-card-${TOOL_ID}`)).toContainText('round 1');
  } finally {
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
