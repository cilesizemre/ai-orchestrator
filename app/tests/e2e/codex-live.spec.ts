import { execFile, execFileSync, type ExecFileOptions } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { resolveCodexBinary } from '../../server/acp/codexRuntime.js';
import { extractCommandString } from '../../server/impl/stageCommands.js';
import { shellQuote } from '../../server/subscriptions/shellQuote.js';
import { e2eLaunch, launchE2eApp } from './appEnv.js';
import { writeQuotaStub } from './quotaStub.js';

function exec(file: string, args: string[], opts: ExecFileOptions): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { ...opts, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) reject(error);
      else resolve({ stdout, stderr });
    });
    // Noninteractive Codex appends piped stdin to the prompt; give it a real EOF.
    child.stdin?.end();
  });
}
const aiHome = path.resolve(import.meta.dirname, '../../..');
const executablePath = process.env.CODEX_E2E_APP;

interface LaunchPlan {
  command: string[];
  exports: Record<string, string>;
  unset: string[];
}

function planEnv(base: Record<string, string>, plan: LaunchPlan): Record<string, string> {
  const env = { ...base, ...plan.exports };
  for (const key of plan.unset) {
    delete env[key];
  }
  return env;
}

function trustedGitEnv(): Record<string, string> {
  const words = execFileSync('/bin/bash', ['-c', '. "$IMPL_HOME/lib/core-lib.sh"; git_trusted_env; printf \'%s\\0\' "${GIT_TRUSTED_ENV[@]}"'], {
    env: { ...process.env, IMPL_HOME: aiHome }, encoding: 'utf8',
  });
  return Object.fromEntries(words.split('\0').filter(Boolean).map((word) => {
    const at = word.indexOf('=');
    return [word.slice(0, at), word.slice(at + 1)];
  }));
}

const PLAN_TITLE = 'Fix addition';

function desktopCommands(promptFile: string, repo: string): string[] {
  const git = process.platform === 'darwin'
    ? execFileSync('/usr/bin/xcrun', ['--find', 'git'], { encoding: 'utf8', timeout: 5_000 }).trim()
    : 'git';
  return [
    `impl plan set ${JSON.stringify(PLAN_TITLE)}`,
    `impl run ${shellQuote(promptFile)} --repo ${shellQuote(repo)} --pick codex:sol:low --allow 'node --test*' --task 1`,
    `${shellQuote(git)} --no-pager diff HEAD -- math.cjs math.test.cjs`,
    `${shellQuote(process.execPath)} --test math.test.cjs`,
    'impl plan done 1',
  ];
}

function desktopPrompt(commands: readonly string[]): string {
  return [
    'The single-stage plan Fix addition is approved. This disposable fixture is ready. The test harness handles account, quota and setup checks. The ai-impl workflow for this task is given below.',
    'Use only the shell commands numbered below. Run exactly one command at a time from the current repo. Copy each command as written and wait for it to exit before the next. If the shell returns a process session ID, poll that process to completion.',
    'Use sandbox_permissions require_escalated on the first request for steps 1, 2 and 5. Ask for user approval of each specific command. These commands must write to fixture directories outside the coordinator sandbox, and step 2 also needs network access.',
    'Skip separate quota, provider, skill, memory and repository discovery. Do not run other commands, edit the files yourself, commit or delete files.',
    '',
    ...commands.map((command, index) => `${index + 1}. \`${command}\``),
    '',
    'Before step 5, verify step 2 reported status: ok, the diff only fixes math.cjs, and the test in step 4 passed. If a command fails, report the failed step and stop. After step 5 succeeds, report exactly DESKTOP_DELEGATION_OK as its own final paragraph.',
  ].join('\n');
}

function lastToolCategory(dataDir: string, sessionId: string | null): string {
  if (!sessionId || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return 'unavailable';
  try {
    const fd = fs.openSync(path.join(dataDir, 'sessions', sessionId, 'events.jsonl'), 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const tail = Buffer.alloc(Math.min(size, 64 * 1024));
      fs.readSync(fd, tail, 0, tail.length, size - tail.length);
      for (const line of tail.toString('utf8').split('\n').reverse()) {
        let update: { sessionUpdate?: string; kind?: string; rawInput?: unknown; title?: string } | undefined;
        try {
          update = JSON.parse(line)?.payload?.params?.update;
        } catch {
          continue;
        }
        if (update?.sessionUpdate !== 'tool_call') continue;
        const label = extractCommandString(update.rawInput) ?? update.title ?? '';
        if (/\bimpl plan set\b/.test(label)) return 'record plan';
        if (/\bimpl run\b/.test(label)) return 'delegate implementation';
        if (/\bimpl plan done\b/.test(label)) return 'complete plan';
        if (/\bimpl usage\b/.test(label)) return 'quota check';
        if (/--no-pager diff\b/.test(label)) return 'review diff';
        if (/--test math\.test\.cjs\b/.test(label)) return 'run tests';
        return update.kind === 'read' || update.kind === 'search' ? update.kind : 'other tool';
      }
      return 'none logged in the last 64 KiB';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return 'unavailable';
  }
}

test.describe('live Codex with the existing ChatGPT account', () => {
  test.skip(process.env.RUN_LIVE_CODEX !== '1', 'Opt in with RUN_LIVE_CODEX=1; uses the signed-in ChatGPT account');
  test.setTimeout(360_000);

  function workspace() {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-codex-live-')));
    const repo = path.join(root, 'repo');
    const state = path.join(root, 'state');
    const roots = path.join(root, 'roots');
    fs.mkdirSync(repo);
    fs.mkdirSync(state);
    fs.writeFileSync(roots, `${root}\n`);
    fs.writeFileSync(path.join(repo, 'math.cjs'), 'exports.add = (a, b) => a - b;\n');
    fs.writeFileSync(path.join(repo, 'math.test.cjs'), `const {test} = require('node:test');
const assert = require('node:assert/strict');
const {add} = require('./math.cjs');
test('adds two numbers', () => assert.equal(add(2, 3), 5));
`);
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-m', 'initial'], { cwd: repo });
    const launch = e2eLaunch(root, { dataDir: path.join(root, 'data'), ...(executablePath ? { mainEntry: null } : {}) });
    const env = launch.env;
    delete env.AI_DRY_RUN;
    env.CODEX_HOME = process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex');
    env.CODEX_BIN = resolveCodexBinary();
    env.PATH = `${path.join(aiHome, 'bin')}${path.delimiter}${env.PATH ?? ''}`;
    env.AI_IMPL_CHAIN = 'codex';
    env.AI_ORCHESTRATOR_HOME = aiHome;
    env.AI_ORCHESTRATOR_ROOTS_FILE = roots;
    env.AI_ORCHESTRATOR_STATE_ROOT = state;
    const prompt = path.join(root, 'implement.md');
    fs.writeFileSync(prompt, `# Fix addition
Fix math.cjs so add(2,3) returns 5. Keep math.test.cjs unchanged.
Use impl_read_file to obtain the current SHA-256 and impl_write_file to edit the file.
Verify using impl_command with argv ["node","--test","math.test.cjs"]. Do not delete or move files.
Report the test result. Do not commit.
`);
    return { root, repo, state, env, prompt, dataDir: launch.env.AI_ORCHESTRATOR_DATA_DIR!, args: launch.args };
  }

  test('CLI coordinator uses the real ChatGPT account', async () => {
    const w = workspace();
    try {
      const dryRun = await exec(path.join(aiHome, 'bin/ai'), [
        '--coordinator', 'codex', '--implementor', 'codex', '--coordinator-model', 'sol',
        '--coordinator-effort', 'low', '--coordinator-mode', 'default', '--dry-run', '--json',
      ], { cwd: w.repo, env: w.env, timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
      const plan = JSON.parse(dryRun.stdout) as LaunchPlan;
      const [binary, ...flags] = plan.command;
      expect(binary).toBe(w.env.CODEX_BIN);
      const coordinator = await exec(binary!, [
        ...flags, 'exec', '--json', 'Do not use tools. Reply with exactly CLI_COORDINATOR_OK.',
      ], { cwd: w.repo, env: planEnv(w.env, plan), timeout: 90_000, maxBuffer: 8 * 1024 * 1024 });
      expect(coordinator.stdout).toContain('CLI_COORDINATOR_OK');
    } finally {
      fs.rmSync(w.root, { recursive: true, force: true });
    }
  });

  test('native implementer command sandbox runs tests and protects nested agent settings', async () => {
    const w = workspace();
    try {
      for (const dir of ['.codex', 'nested/.claude']) {
        fs.mkdirSync(path.join(w.repo, dir), { recursive: true });
        fs.writeFileSync(path.join(w.repo, dir, 'guard.txt'), 'protected');
      }
      fs.writeFileSync(path.join(w.repo, 'sandbox.test.cjs'), `const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
test('workspace writes work and settings stay read-only', () => {
  fs.writeFileSync('sandbox-output.txt', 'allowed');
  for (const file of ['.codex/guard.txt', 'nested/.claude/guard.txt']) {
    assert.throws(() => fs.writeFileSync(file, 'bad'), error => ['EPERM','EACCES','EROFS'].includes(error.code));
    assert.equal(fs.readFileSync(file, 'utf8'), 'protected');
  }
});
`);
      const probe = `import importlib.util,json,sys
spec=importlib.util.spec_from_file_location('impl',sys.argv[1])
module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
print(json.dumps(module.run_command(sys.argv[2],module.Policy(sys.argv[3],['node --test*']),['node','--test','sandbox.test.cjs'])))`;
      const { stdout } = await exec('python3', ['-c', probe, path.join(aiHome, 'codex/implementer.py'), w.env.CODEX_BIN!, w.repo], {
        cwd: w.repo, env: { ...w.env, ...trustedGitEnv(), PYTHONPYCACHEPREFIX: path.join(w.root, 'pycache') }, timeout: 30_000,
      });
      const result = JSON.parse(stdout);
      expect(result.exit_code, result.output).toBe(0);
      expect(fs.readFileSync(path.join(w.repo, 'sandbox-output.txt'), 'utf8')).toBe('allowed');
    } finally {
      fs.rmSync(w.root, { recursive: true, force: true });
    }
  });

  test('CLI implementer runs and resumes against the real ChatGPT account', async ({}, info) => {
    const w = workspace();
    try {
      const first = await exec(path.join(aiHome, 'bin/impl'), [
        'run', w.prompt, '--repo', w.repo, '--pick', 'codex:sol:low', '--allow', 'node --test*',
      ], { cwd: w.repo, env: w.env, timeout: 150_000, maxBuffer: 16 * 1024 * 1024 });
      expect(first.stdout).toMatch(/^status: ok$/m);
      execFileSync(process.execPath, ['--test', 'math.test.cjs'], { cwd: w.repo });
      const stages = fs.readdirSync(w.state).filter((name) => name.startsWith('st-'));
      expect(stages).toHaveLength(1);
      const stage = stages[0]!;
      const firstSummary = JSON.parse(fs.readFileSync(path.join(w.state, stage, 'round-1/summary.json'), 'utf8'));
      expect(firstSummary.backend).toBe('codex');
      expect(firstSummary.model.resolved).toBe('gpt-6.2-sol');
      expect(firstSummary.session).toBeTruthy();
      const results = fs.readFileSync(path.join(w.state, stage, 'round-1/child.out'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
      const result = results.find(event => event.type === 'codex_result');
      expect(result.commands).toContainEqual(expect.objectContaining({ argv: ['node', '--test', 'math.test.cjs'], exit_code: 0 }));
      const feedback = path.join(w.root, 'feedback.md');
      fs.writeFileSync(feedback, 'Keep files unchanged. Read math.cjs with impl_read_file and report exactly RESUME_OK if the addition fix remains in place.');
      const resumed = await exec(path.join(aiHome, 'bin/impl'), ['resume', stage, feedback, '--pick', 'codex:sol:low'], {
        cwd: w.repo, env: w.env, timeout: 120_000, maxBuffer: 16 * 1024 * 1024,
      });
      expect(resumed.stdout).toMatch(/^status: ok$/m);
      expect(resumed.stdout).toContain('RESUME_OK');
      const secondSummary = JSON.parse(fs.readFileSync(path.join(w.state, stage, 'round-2/summary.json'), 'utf8'));
      expect(secondSummary.session).toBe(firstSummary.session);
      await info.attach('live-cli-results', { body: `${first.stdout}\n${resumed.stdout}`, contentType: 'text/plain' });
    } finally {
      fs.rmSync(w.root, { recursive: true, force: true });
    }
  });

  async function waitWithPermissions(
    win: Page,
    fixture: { dataDir: string; state: string; commands: readonly string[] },
    phase: string,
    predicate: () => boolean | Promise<boolean>,
    timeout = 180_000,
  ) {
    const until = Date.now() + timeout;
    const session = win.locator('[data-testid="session-item"][aria-current="page"]');
    const pending = win.locator('main [data-permission-request-id][data-state="pending"]');
    const fail = async (reason: string): Promise<never> => {
      const snapshot = await session.evaluateAll((items) => ({
        id: items[0]?.getAttribute('data-session-id') ?? null,
        status: items[0]?.querySelector('[data-testid="session-dot"]')?.getAttribute('data-status') ?? 'unselected',
      }));
      const status = ['starting', 'running', 'waiting', 'idle', 'error', 'disconnected'].includes(snapshot.status)
        ? snapshot.status : 'unavailable';
      throw new Error(`${reason} while waiting for ${phase}. Session status: ${status}. Stage directories: ${listStages(fixture.state).length}. Last tool: ${lastToolCategory(fixture.dataDir, snapshot.id)}.`);
    };
    while (!(await predicate())) {
      if (Date.now() > until) await fail('Timed out');
      const card = pending.first();
      const allow = card.locator('[data-permission-option="allow_once"]');
      if (await allow.isVisible() && await allow.isEnabled()) {
        const detail = await card.evaluate((element) => element.querySelector('pre')?.textContent?.trim() || element.getAttribute('aria-label')?.trim() || '');
        if (!fixture.commands.includes(detail)) await fail('Unexpected command requested approval');
        await allow.click();
      }
      const finished = session.locator('[data-testid="session-dot"]:is([data-status="idle"], [data-status="error"], [data-status="disconnected"])');
      if (await finished.count() && !(await predicate())) await fail('Coordinator ended early');
      await win.waitForTimeout(250);
    }
  }

  function listStages(state: string): string[] {
    return fs.readdirSync(state).filter((name) => name.startsWith('st-'));
  }

  function completedStage(state: string): string | undefined {
    return listStages(state).find((stage) => {
      const file = path.join(state, stage, 'summary.json');
      return fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).final_status === 'ok';
    });
  }

  test('desktop Codex coordinator delegates to Codex implementer and reloads its conversation', async ({}, info) => {
    const w = workspace();
    const data = w.dataDir;
    w.env.AI_ORCHESTRATOR_QUOTA_IMPL_BIN = writeQuotaStub(w.root);
    const options = {
      ...(executablePath ? { executablePath } : {}),
      args: w.args,
      env: w.env,
    };
    let app = await launchE2eApp(options);
    try {
      let win = await app.firstWindow();
      const errors: string[] = [];
      win.on('pageerror', (error) => errors.push(error.message));
      await expect(win.getByTestId('connection-dot')).toHaveAttribute('data-state', 'connected');
      await expect(win.getByLabel('Repository')).toHaveValue(w.repo);
      const coordinator = win.getByLabel('Coordinator subscription');
      await coordinator.selectOption('codex');
      await expect(coordinator).toHaveValue('codex');
      await win.getByLabel('Coordinator model').selectOption('sol');
      await win.getByLabel('Coordinator effort').selectOption('low');
      await win.getByLabel('Coordinator mode', { exact: true }).selectOption('default');
      if (!(await win.getByTestId('implementer-row-codex').count())) {
        await win.getByRole('button', { name: '+ Add implementer', exact: true }).click();
        await win.getByRole('button', { name: 'Add codex', exact: true }).click();
      }
      for (const backend of ['claude', 'agy', 'opencode', 'deepseek']) {
        const remove = win.getByRole('button', { name: `Remove ${backend}`, exact: true });
        if (await remove.count()) await remove.click();
      }
      await win.getByLabel('codex max effort').selectOption('low');
      await win.getByLabel('Checkout').selectOption('current');
      const commands = desktopCommands(w.prompt, w.repo);
      const fixture = { dataDir: data, state: w.state, commands };
      await win.getByLabel('What should we do?').fill(desktopPrompt(commands));
      await expect(win.getByRole('button', { name: '⏎ Start' })).toBeEnabled();
      await win.getByLabel('What should we do?').press('Enter');
      await waitWithPermissions(win, fixture, 'delegated stage', () => completedStage(w.state) !== undefined);
      const stage = completedStage(w.state)!;
      const summary = JSON.parse(fs.readFileSync(path.join(w.state, stage, 'summary.json'), 'utf8'));
      expect(summary.task).toBe('1');
      const implementation = fs.readFileSync(path.join(w.state, stage, 'round-1/child.out'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).find(event => event.type === 'codex_result');
      expect(implementation.commands).toContainEqual(expect.objectContaining({ argv: ['node', '--test', 'math.test.cjs'], exit_code: 0 }));
      execFileSync(process.execPath, ['--test', 'math.test.cjs'], { cwd: w.repo });
      await expect(win.getByTestId('session-panel')).toContainText('Codex', { timeout: 60_000 });
      await waitWithPermissions(win, fixture, 'coordinator verification and plan completion', () =>
        win.getByText('DESKTOP_DELEGATION_OK', { exact: true }).last().isVisible(), 60_000);
      await expect(win.getByText('DESKTOP_DELEGATION_OK', { exact: true }).last()).toBeVisible({ timeout: 60_000 });
      await expect(win.locator('[data-testid^="stage-card-"]')).toBeVisible();
      await expect(win.getByTestId('tile-tasks')).toContainText('1 / 1 done');
      const sessionFiles = fs.readdirSync(path.join(data, 'sessions'));
      expect(sessionFiles).toHaveLength(1);
      const sessionId = sessionFiles[0]!;
      const metaPath = path.join(data, 'sessions', sessionId, 'session.json');
      const before = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      const plan = JSON.parse(fs.readFileSync(path.join(data, 'sessions', sessionId, 'plan.json'), 'utf8'));
      expect(plan.tasks).toEqual([{ id: '1', title: PLAN_TITLE, done: true }]);
      await expect(win.locator(`[data-session-id="${sessionId}"]`).getByTestId('session-dot')).toHaveAttribute('data-status', 'idle', { timeout: 30_000 });
      expect(before.team.coordinator.backend).toBe('codex');
      expect(before.team.implementers).toEqual([{ backend: 'codex', maxEffort: 'low' }]);
      const screenshot = info.outputPath('codex-desktop.png');
      await win.screenshot({ path: screenshot });
      await info.attach('Codex desktop', { path: screenshot, contentType: 'image/png' });
      await app.close();
      app = await launchE2eApp(options);
      win = await app.firstWindow();
      await expect(win.getByTestId('connection-dot')).toHaveAttribute('data-state', 'connected');
      await win.locator(`[data-session-id="${sessionId}"]`).click();
      const input = win.getByLabel('Message the coordinator');
      await expect(input).toBeEnabled({ timeout: 30_000 });
      await input.fill('Do not use tools or change files. Reply with exactly DESKTOP_RESUMED_OK.');
      await input.press('Enter');
      await expect(win.getByText('DESKTOP_RESUMED_OK', { exact: true }).last()).toBeVisible({ timeout: 60_000 });
      const after = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      expect(after.acpSessionId).toBe(before.acpSessionId);
      expect(errors).toEqual([]);
    } finally {
      await app.close();
      fs.rmSync(w.root, { recursive: true, force: true });
    }
  });
});
