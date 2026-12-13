import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { Subscription } from '../../shared/types.js';
import { AI_HOME, e2eLaunch, launchE2eApp } from './appEnv.js';
import { writeQuotaStub } from './quotaStub.js';

const PICKS = ['deepseek@deepseek-work:flash:max', 'deepseek@deepseek-personal:flash:max'];
const COORDINATOR_ID = 'codex-chatgpt';
const IMPLEMENTER_ROUTES = [
  { backend: 'deepseek', subscriptionId: 'deepseek-work', maxEffort: 'high', allowFixed: false },
  { backend: 'deepseek', subscriptionId: 'deepseek-personal', maxEffort: 'medium', allowFixed: false },
];
const WORK_KEY = 'fixture-work-keychain-secret';
const PERSONAL_KEY = 'fixture-personal-keychain-secret';
const WORK_ENV = 'fixture-work-environment-secret';
const PERSONAL_ENV = 'fixture-personal-environment-secret';
const SECRETS = [WORK_KEY, PERSONAL_KEY, WORK_ENV, PERSONAL_ENV];
const TOOL_ID = 'implementers-fallback';
const FINISHED = 'The fixture implementer stage finished.';

function readJson(file: string) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function expectNoSecrets(text: string) {
  for (const secret of SECRETS) expect(text.includes(secret), 'private fixture value reached an output').toBe(false);
}

function fixture(root: string) {
  const dataDir = path.join(root, 'data');
  const repo = path.join(root, 'repo');
  const bin = path.join(root, 'bin');
  const roots = path.join(root, 'roots');
  const prompt = path.join(root, 'implementation.md');
  const settings = path.join(dataDir, 'settings.json');
  const scenario = path.join(root, 'scenario.json');
  const attempts = path.join(root, 'provider-attempts.jsonl');
  const handoff = path.join(root, 'terminal-handoff.json');
  const recovered = path.join(root, 'work-recovered');
  const launch = e2eLaunch(root, { dataDir });
  const { env, homeDir, stateRoot } = launch;
  const config = {
    work: path.join(homeDir, 'DeepSeek work'),
    personal: path.join(homeDir, 'DeepSeek personal'),
    codex: path.join(homeDir, 'Codex ChatGPT'),
  };
  for (const dir of [repo, bin, ...Object.values(config)]) fs.mkdirSync(dir);
  for (const dir of [config.work, config.personal]) fs.writeFileSync(path.join(dir, 'settings.json'), '{}');
  fs.writeFileSync(prompt, 'Implement using the named account chain.\n');
  fs.writeFileSync(roots, root + '\n');
  fs.writeFileSync(path.join(repo, 'README'), 'fixture repository\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env, stdio: 'pipe' });
  git('init', '-b', 'main');
  git('add', 'README');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', 'commit', '-m', 'init');

  const subscriptions: Subscription[] = [
    {
      id: 'deepseek-work', name: 'DeepSeek · Work', backend: 'deepseek', enabled: true, isDefault: false,
      configDir: config.work, preLaunchCommand: null, keychainService: 'fixture-work',
      env: { PROFILE_FIXTURE_TOKEN: WORK_ENV, CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1' }, models: ['flash'], showQuota: false,
    },
    {
      id: 'deepseek-personal', name: 'DeepSeek · Personal', backend: 'deepseek', enabled: true, isDefault: true,
      configDir: config.personal, preLaunchCommand: null, keychainService: 'fixture-personal',
      env: { PROFILE_FIXTURE_TOKEN: PERSONAL_ENV }, models: ['pro', 'flash'], showQuota: false,
    },
    {
      id: COORDINATOR_ID, name: 'Codex · ChatGPT fixture', backend: 'codex', enabled: true, isDefault: true,
      configDir: null, preLaunchCommand: null, env: { CODEX_HOME: config.codex }, models: null, showQuota: false,
    },
  ];
  fs.writeFileSync(settings, JSON.stringify({
    subscriptions, teamPickerFolded: false, lastRepo: repo,
    lastTeam: { coordinator: { backend: 'codex', model: 'sol', effort: 'high', mode: 'auto', subscriptionId: COORDINATOR_ID }, implementers: [] },
  }), { mode: 0o600 });

  const script = (name: string, source: string) => {
    const file = path.join(bin, name);
    fs.writeFileSync(file, source, { mode: 0o755 });
    return file;
  };
  env.PATH = [bin, env.PATH].filter(Boolean).join(path.delimiter);
  env.SHELL = script('login-path', '#!/bin/sh\nprintf %s "$PATH"\n');
  env.AI_ORCHESTRATOR_ROOTS_FILE = roots;
  env.AI_ORCHESTRATOR_QUOTA_IMPL_BIN = writeQuotaStub(bin);
  delete env.IMPL_ADAPTER_DIR;
  script('security', `#!/bin/sh
case "$5" in
  fixture-work) printf '%s\\n' '${WORK_KEY}' ;;
  fixture-personal) printf '%s\\n' '${PERSONAL_KEY}' ;;
  *) exit 1 ;;
esac
`);
  script('claude', `#!/usr/bin/env python3
import json
import os
from pathlib import Path
import sys

work_config = ${JSON.stringify(config.work)}
personal_config = ${JSON.stringify(config.personal)}
token = os.environ.get('ANTHROPIC_API_KEY')
configured_env = os.environ.get('PROFILE_FIXTURE_TOKEN')
config = os.environ.get('CLAUDE_CONFIG_DIR')
profiles = {
    work_config: ('work', '${WORK_KEY}', '${WORK_ENV}'),
    personal_config: ('personal', '${PERSONAL_KEY}', '${PERSONAL_ENV}'),
}
account, expected_token, expected_env = profiles.get(config, ('unexpected', None, None))
aligned = (token == expected_token and configured_env == expected_env and account != 'unexpected'
           and os.environ.get('ANTHROPIC_BASE_URL') == 'https://api.deepseek.com/anthropic')
args = sys.argv[1:]
resume = args[args.index('--resume') + 1] if '--resume' in args else None
model = os.environ['ANTHROPIC_MODEL']
with open(${JSON.stringify(attempts)}, 'a') as log:
    print(json.dumps({
        'account': account, 'config': config, 'aligned': aligned, 'resume': resume, 'model': model,
        'codeMode': os.environ.get('CLAUDE_CODE_EXPERIMENTAL_CODE_MODE'),
        'effort': os.environ.get('CLAUDE_CODE_EFFORT_LEVEL'),
    }), file=log)

sys.stdin.read()
session = resume or account + '-session'
result = {'type': 'result', 'session_id': session, 'modelUsage': {model: {}}}
if not aligned:
    print(json.dumps(dict(result, subtype='error_during_execution', is_error=True, result='unexpected account binding')))
    sys.exit(2)
if account == 'work' and not Path(${JSON.stringify(recovered)}).exists():
    Path('discarded-work.txt').write_text('rollback this work')
    print(json.dumps(dict(result, subtype='error_during_execution', is_error=True, api_error_status=429,
                          result='quota reached ' + token)))
    sys.exit(1)
Path('published-personal.txt' if account == 'personal' else 'published-work.txt').write_text(session)
print('fixture environment: ' + configured_env, file=sys.stderr)
print(json.dumps(dict(result, subtype='success', is_error=False, result='fixture result ' + token)))
`);
  env.CODEX_BIN = script('codex', `#!/usr/bin/env python3
import json
import os
from pathlib import Path
import sys

if os.environ.get('CODEX_HOME') != ${JSON.stringify(config.codex)}:
    sys.exit('Wrong fixture Codex home')
if sys.argv[1:] == ['login', 'status']:
    print('Logged in using ChatGPT')
    sys.exit(0)
wire = json.loads(os.environ['AI_IMPL_ROUTES_JSON'])
Path(${JSON.stringify(handoff)}).write_text(json.dumps({
    'coordinator': os.environ['AI_COORDINATOR'],
    'coordinatorSubscription': os.environ['AI_COORDINATOR_SUBSCRIPTION_ID'],
    'routes': wire['routes'],
}))
if 'FIXTURE_RESUME_STAGE' in os.environ:
    args = ['resume', os.environ['FIXTURE_RESUME_STAGE'], ${JSON.stringify(prompt)}, '--saved-picks']
else:
    args = ['run', ${JSON.stringify(prompt)}, '--pick', '${PICKS[0]}', '--pick', '${PICKS[1]}']
os.execvp('impl', ['impl', *args])
`);
  return { launch, prompt, scenario, settings, repo, dataDir, attempts, handoff, recovered, config, stateRoot };
}

type Fixture = ReturnType<typeof fixture>;

function readAttempts(f: Fixture) {
  return fs.readFileSync(f.attempts, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
}

function assertFallback(f: Fixture) {
  const [stageId, ...extraStages] = fs.readdirSync(f.stateRoot).filter((name) => name.startsWith('st-'));
  expect(extraStages).toEqual([]);
  expect(stageId).toBeDefined();
  const stage = path.join(f.stateRoot, stageId!);
  const work = readJson(path.join(stage, 'round-1/summary.json'));
  const personal = readJson(path.join(stage, 'round-2/summary.json'));
  expect(work).toMatchObject({ subscription_id: 'deepseek-work', account_name: 'DeepSeek · Work', status: 'quota', disposition: 'discarded' });
  expect(personal).toMatchObject({ subscription_id: 'deepseek-personal', account_name: 'DeepSeek · Personal', status: 'ok', disposition: 'published' });
  expect(readAttempts(f)).toMatchObject([
    { account: 'work', config: f.config.work, aligned: true, resume: null, effort: 'high', codeMode: '1' },
    { account: 'personal', config: f.config.personal, aligned: true, resume: null, effort: 'medium', codeMode: '0' },
  ]);
  expect(fs.existsSync(path.join(f.repo, 'discarded-work.txt'))).toBe(false);
  expect(fs.readFileSync(path.join(f.repo, 'published-personal.txt'), 'utf8')).toBe('personal-session');
  for (const local of ['summary.json', 'round-1/summary.json', 'round-1/child.out', 'round-1/stderr.log',
    'round-2/summary.json', 'round-2/child.out', 'round-2/stderr.log']) {
    expectNoSecrets(fs.readFileSync(path.join(stage, local), 'utf8'));
  }
  return { stage, stageId: stageId! };
}

test('launches a named DeepSeek fallback from the Electron team picker', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-account-desktop-')));
  let app: Awaited<ReturnType<typeof launchE2eApp>> | null = null;
  try {
    const f = fixture(root);
    f.launch.env.AI_ORCHESTRATOR_FAKE_AGENT = f.scenario;
    fs.writeFileSync(f.scenario, JSON.stringify({ steps: [
      { expect: 'prompt' },
      { implRun: { toolCallId: TOOL_ID, promptFile: f.prompt, picks: PICKS } },
      { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: FINISHED } } },
      { stop: 'end_turn' },
    ] }));

    app = await launchE2eApp(f.launch);
    const win = await app.firstWindow();
    await expect(win.getByTestId('connection-dot')).toHaveAttribute('data-state', 'connected');
    await expect(win.getByLabel('Repository')).toHaveValue(f.repo);
    await win.getByLabel('Checkout').selectOption('current');
    await win.getByLabel('Coordinator subscription').selectOption(COORDINATOR_ID);

    for (const [id, label, cap] of [
      ['deepseek-work', 'DeepSeek · Work', 'high'], ['deepseek-personal', 'DeepSeek · Personal', 'medium'],
    ] as const) {
      await win.getByRole('button', { name: 'Add implementer' }).click();
      await win.getByRole('button', { name: `Add ${label}`, exact: true }).click();
      const row = win.getByTestId(`implementer-row-deepseek@${id}`);
      await row.getByLabel(/max effort/i).selectOption(cap);
      await expect(row.getByText('flash', { exact: true })).toBeVisible();
    }
    await expect(win.getByTestId('implementer-row-deepseek@deepseek-work').getByText('pro', { exact: true })).toHaveCount(0);
    const command = win.getByTestId('cli-command');
    await expect(command).toContainText(`--coordinator-subscription ${COORDINATOR_ID}`);
    await expect(command).toContainText('deepseek@deepseek-work:high,deepseek@deepseek-personal:medium');
    const preview = win.getByRole('list', { name: 'Terminal launch routes and warnings' });
    await expect(preview).toContainText('DeepSeek · Work');
    await expect(preview).toContainText('DeepSeek · Personal');
    expectNoSecrets(await preview.innerText());
    const prompt = win.getByLabel('What should we do?');
    await prompt.fill('Exercise the named fallback chain');
    await win.getByRole('button', { name: '⏎ Start' }).click();
    await expect(win.getByText(FINISHED)).toBeVisible({ timeout: 25_000 });
    await expect(win.getByTestId('coordinator-pill')).toContainText('Codex · ChatGPT fixture');
    assertFallback(f);

    const card = win.getByTestId(`stage-card-${TOOL_ID}`);
    await expect(card).toContainText('DeepSeek · Work');
    await expect(card).toContainText('DeepSeek · Personal');
    await expect(card).toContainText('round 2');
    await expect(card).toContainText('quota');
    expectNoSecrets(await card.innerText());
    const implementers = [
      { backend: 'deepseek', subscriptionId: 'deepseek-work', maxEffort: 'high' },
      { backend: 'deepseek', subscriptionId: 'deepseek-personal', maxEffort: 'medium' },
    ];
    await expect.poll(() => readJson(f.settings).lastTeamByRepo[f.repo]?.implementers).toEqual(implementers);
    const sessionId = new URL(win.url()).hash.split('/').pop()!;
    const sessionDir = path.join(f.dataDir, 'sessions', sessionId);
    const persisted = fs.readFileSync(path.join(sessionDir, 'session.json'), 'utf8');
    expectNoSecrets(persisted);
    expect(JSON.parse(persisted).team).toMatchObject({ coordinator: { subscriptionId: COORDINATOR_ID }, implementers });
    expectNoSecrets(fs.readFileSync(path.join(sessionDir, 'events.jsonl'), 'utf8'));
  } finally {
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('launches the same CLI routes and resumes Personal after Work recovers', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-account-cli-')));
  try {
    const f = fixture(root);
    const ai = (...args: string[]) => {
      const result = spawnSync(path.join(AI_HOME, 'bin', 'ai'), [
        '--coordinator', 'codex', '--coordinator-subscription', COORDINATOR_ID,
        '--implementor', 'deepseek@deepseek-work:high,deepseek@deepseek-personal:medium', ...args,
      ], { cwd: f.repo, env: f.launch.env, encoding: 'utf8', timeout: 15_000 });
      if (result.error) throw result.error;
      expectNoSecrets(result.stderr);
      expect(result.status, result.stderr).toBe(0);
      return result.stdout;
    };

    const preview = ai('--dry-run', '--json');
    expectNoSecrets(preview);
    const dryRun = JSON.parse(preview);
    expect(dryRun.implementer_routes).toEqual(IMPLEMENTER_ROUTES);
    expect(dryRun.coordinator_subscription_id).toBe(COORDINATOR_ID);

    const started = ai();
    expect(started).toContain('fallback: deepseek@deepseek-work quota -> deepseek@deepseek-personal');
    expectNoSecrets(started);
    expect(readJson(f.handoff)).toEqual({
      coordinator: 'codex', coordinatorSubscription: COORDINATOR_ID, routes: dryRun.implementer_routes,
    });
    const { stage, stageId } = assertFallback(f);

    fs.writeFileSync(f.recovered, '');
    f.launch.env.FIXTURE_RESUME_STAGE = stageId;
    const resumed = ai();
    expectNoSecrets(resumed);
    const attempts = readAttempts(f);
    expect(attempts).toHaveLength(3);
    expect(attempts[2]).toMatchObject({ account: 'personal', aligned: true, resume: 'personal-session' });
    expect(readJson(path.join(stage, 'round-3/summary.json'))).toMatchObject({
      subscription_id: 'deepseek-personal', resumed_session: 'personal-session', status: 'ok',
    });
    expect(fs.existsSync(path.join(f.repo, 'published-work.txt'))).toBe(false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
