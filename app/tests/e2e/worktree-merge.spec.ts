import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { e2eLaunch, launchE2eApp } from './appEnv.js';
import { writeQuotaStub } from './quotaStub.js';

function setupMergeRepo(root: string, scenario: string) {
  const repo = path.join(root, 'demo');
  const worktree = path.join(root, '.ai-worktrees', 'demo-retries');
  const rootsFile = path.join(root, 'roots');
  const launch = e2eLaunch(root, { dataDir: path.join(root, 'data') });
  launch.env.AI_ORCHESTRATOR_ROOTS_FILE = rootsFile;
  launch.env.AI_ORCHESTRATOR_FAKE_AGENT = scenario;
  launch.env.AI_ORCHESTRATOR_QUOTA_IMPL_BIN = writeQuotaStub(root);

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, env: launch.env, encoding: 'utf8', stdio: 'pipe' }).trim();
  const commit = (cwd: string, filename: string, contents: string, subject: string) => {
    fs.writeFileSync(path.join(cwd, filename), contents);
    git(cwd, 'add', filename);
    git(cwd, 'commit', '-m', subject);
    return git(cwd, 'rev-parse', 'HEAD');
  };
  fs.mkdirSync(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.test');
  git(repo, 'config', 'commit.gpgsign', 'false');
  const initialHead = commit(repo, 'README.md', '# Merge demo\n', 'init');
  fs.writeFileSync(rootsFile, `${root}\n`);
  return { launch, repo, worktree, git, commit, initialHead };
}

async function startWorktreeSession(app: Awaited<ReturnType<typeof launchE2eApp>>, repo: string) {
  const win = await app.firstWindow();
  await expect(win.getByTestId('connection-dot')).toHaveAttribute('data-state', 'connected');
  await expect(win.getByLabel('Repository')).toHaveValue(repo);
  await win.getByLabel('Checkout').selectOption('worktree');
  await win.getByLabel('Worktree slug').fill('retries');
  const prompt = win.getByLabel('What should we do?');
  await prompt.fill('Add retries');
  await expect(win.getByRole('button', { name: '⏎ Start' })).toBeEnabled();
  await prompt.press('Enter');
  return win;
}

test('updates the merge reminder from the actual worktree before opening the preview', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-merge-summary-e2e-')));
  let app: Awaited<ReturnType<typeof launchE2eApp>> | undefined;
  try {
    const scenario = path.resolve(import.meta.dirname, '../fake-agent/scenarios/hello.json');
    const { launch, repo, worktree, git, commit } = setupMergeRepo(root, scenario);
    app = await launchE2eApp(launch);
    const win = await startWorktreeSession(app, repo);
    const banner = win.getByTestId('status-banner');
    await expect(banner.getByText('Nothing to merge')).toBeVisible();

    fs.writeFileSync(path.join(worktree, 'retries.ts'), 'export const retries = 3;\n');
    const dirty = banner.getByText('Commit worktree changes before merging');
    await expect(dirty).toBeVisible({ timeout: 12_000 });

    commit(worktree, 'retries.ts', 'export const retries = 3;\n', 'Add default retries');
    const toReview = banner.getByText('1 commit to review');
    await expect(toReview).toBeVisible({ timeout: 12_000 });
    await expect(dirty).toHaveCount(0);
    await expect(win.getByRole('dialog', { name: 'Review merge into main' })).toHaveCount(0);

    git(repo, 'worktree', 'remove', worktree);
    await expect(toReview).toHaveCount(0, { timeout: 12_000 });
    await expect(banner.getByText('Nothing to merge')).toHaveCount(0);
  } finally {
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('previews a worktree merge, cancels, and requires a new review after the branch changes', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-merge-e2e-')));
  const scenario = path.join(root, 'scenario.json');
  const stageId = 'st-merge-kept';
  const worktreeTool = 'merge-impl-tool';
  let app: Awaited<ReturnType<typeof launchE2eApp>> | undefined;

  try {
    const { launch, repo, worktree, git, commit, initialHead } = setupMergeRepo(root, scenario);

    const stageDir = path.join(launch.stateRoot, stageId);
    fs.cpSync(path.resolve(import.meta.dirname, '../fixtures/stages/kept'), stageDir, { recursive: true });
    fs.writeFileSync(path.join(stageDir, 'repo'), `${worktree}\n`);
    for (const filename of ['summary.json', 'round-1/summary.json']) {
      const summary = path.join(stageDir, filename);
      fs.writeFileSync(summary, JSON.stringify({ ...JSON.parse(fs.readFileSync(summary, 'utf8')), repo: worktree, stage_id: stageId }));
    }
    fs.writeFileSync(scenario, JSON.stringify({ steps: [
      { expect: 'prompt' },
      { update: {
        sessionUpdate: 'tool_call', toolCallId: worktreeTool,
        title: 'Implement retries', kind: 'execute', status: 'completed',
        rawInput: { command: 'impl run /tmp/implementation.md --pick stub:x:high' },
        rawOutput: `stage_id: ${stageId}\nstatus: kept\nreason: workspace_kept\n`,
      } },
      { stop: 'end_turn' },
    ] }));

    app = await launchE2eApp(launch);
    const win = await startWorktreeSession(app, repo);

    const bar = win.getByTestId('merge-bar');
    const review = bar.getByRole('button', { name: 'Merge into main', exact: true });
    const dialog = win.getByRole('dialog', { name: 'Review merge into main' });
    const confirm = dialog.getByRole('button', { name: 'Merge into main' });
    await expect(win.getByTestId(`stage-card-${worktreeTool}`).getByText('Kept for review', { exact: true })).toBeVisible();
    await expect(review).toBeEnabled();

    await review.click();
    await expect(dialog.getByText('Nothing to merge')).toBeVisible();
    await expect(dialog.getByText('1 stage kept changes in a private workspace.')).toBeVisible();
    await expect(confirm).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(bar.getByText('Nothing to merge')).toBeVisible();
    await expect(bar.getByText(/Merged into/)).toHaveCount(0);
    await expect(bar.getByRole('button', { name: 'Remove worktree and branch' })).toHaveCount(0);

    commit(worktree, 'retries.ts', 'export const retries = 3;\n', 'Add default retries');
    await review.click();
    await expect(dialog.getByText('1 commit · 1 file')).toBeVisible();
    await expect(dialog.getByText('Add default retries')).toBeVisible();
    await win.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(initialHead);
    expect(fs.existsSync(path.join(repo, 'retries.ts'))).toBe(false);

    await review.click();
    await expect(confirm).toBeEnabled();
    const finalWorktree = commit(worktree, 'README.md', '# Merge demo with retries\n', 'Document retries');
    await confirm.click();
    await expect(bar.getByText('A branch changed after you opened the preview. Review the merge again.')).toBeVisible();
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(initialHead);

    await review.click();
    await expect(dialog.getByText('2 commits · 2 files')).toBeVisible();
    await expect(dialog.getByText('Document retries')).toBeVisible();
    await confirm.click();
    await expect(bar.getByText('Merged into main')).toBeVisible();
    expect(git(repo, 'rev-parse', 'HEAD^1')).toBe(initialHead);
    expect(git(repo, 'rev-parse', 'HEAD^2')).toBe(finalWorktree);
    expect(fs.readFileSync(path.join(repo, 'retries.ts'), 'utf8')).toBe('export const retries = 3;\n');
  } finally {
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
