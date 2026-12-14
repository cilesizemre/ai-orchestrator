import fs from 'node:fs/promises';
import os from 'node:os';
import type { Express, Response } from 'express';
import { applyImplementerRouteEnv } from '../../shared/catalog.js';
import type { CliBackendCheck, CliSetupCheck } from '../../shared/cliSetup.js';
import { ImplementerRouteError, resolveImplementerRoutes, supportsImplementerRouteCli } from '../../shared/implementerRoutes.js';
import { isSecretEnvKey, resolveCoordinatorSubscription } from '../../shared/subscriptions.js';
import { ACTIVE_BACKENDS, type CoordinatorBackend, type Subscription, type Team } from '../../shared/types.js';
import { resolveCodexBinary } from '../acp/codexRuntime.js';
import { isAllowedOrigin } from '../security.js';
import { buildChildEnv, expandHome } from '../subscriptions/childEnv.js';
import { parseTeam } from '../teamInput.js';
import { cliFailure, findCliRepo, type CliRoutesContext } from './context.js';

const CHECK_TIMEOUT_MS = 30_000;
const UPDATE_IMPL = 'Update ai-orchestrator CLI to check named implementer accounts.';

function linesOf(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function parseSetupCheck(
  stdout: string,
  stderr: string,
  exitCode: CliSetupCheck['exitCode'],
  namedAccounts: Subscription[],
  redact: (text: string) => string,
): CliSetupCheck {
  const result: CliSetupCheck = { exitCode, repository: [], backends: [], routes: [], stderr: linesOf(redact(stderr)).slice(-5) };
  const names = new Map(namedAccounts.map((account) => [account.id, account.name]));
  let backend: CliBackendCheck | null = null;
  let section: string[] = result.repository;
  for (const raw of linesOf(stdout)) {
    const [, heading, subscriptionId] = /^== ([a-z0-9][a-z0-9_-]*)(?:@([a-z0-9-]{1,64}))? ==$/.exec(raw) ?? [];
    if (heading === 'routes' && !subscriptionId) {
      backend = null;
      section = result.routes;
    } else if (heading) {
      const accountName = subscriptionId && names.get(subscriptionId);
      backend = {
        backend: heading, ...(subscriptionId ? { subscriptionId } : {}), ...(accountName ? { accountName } : {}),
        ready: false, readiness: null, transport: null, diagnostics: [], fixes: [],
      };
      result.backends.push(backend);
      section = backend.diagnostics;
    } else {
      if (backend?.subscriptionId && raw.startsWith('account: ')) continue;
      readSetupLine(raw, backend, section, redact);
    }
  }
  return result;
}

function readSetupLine(line: string, backend: CliBackendCheck | null, section: string[], redact: (text: string) => string): void {
  if (backend && line.startsWith('readiness: ')) {
    const readiness = line.slice('readiness: '.length);
    backend.readiness = redact(readiness);
    backend.ready = /^ready(?:$|\s)/.test(readiness);
  } else if (backend && line.startsWith('transport: ')) {
    backend.transport = redact(line.slice('transport: '.length));
  } else if (backend && /^fix: /i.test(line)) {
    backend.fixes.push(redact(line.slice('fix: '.length)));
  } else if (backend) {
    const inlineFix = / \(((?:run[: ]|set |Keychain service |[^()]+ needs settings\.json)[^\n]*)\)$/.exec(line);
    if (inlineFix?.[1]) {
      backend.diagnostics.push(redact(line.slice(0, inlineFix.index)));
      backend.fixes.push(redact(inlineFix[1]));
    } else {
      backend.diagnostics.push(redact(line));
    }
  } else {
    section.push(redact(line));
  }
}

function diagnosticRedactor(coordinator: Subscription | null, implementers: Subscription[], homeDir: string) {
  const coordinatorSecrets = Object.entries(coordinator?.env ?? {})
    .filter(([name]) => isSecretEnvKey(name)).map(([, value]) => value);
  const implementerSettings = implementers.flatMap(({ env, configDir, keychainService }) => [
    ...Object.values(env),
    ...Object.values(env).filter((value) => value.startsWith('~/')).map((value) => expandHome(value, homeDir)),
    configDir, configDir && expandHome(configDir, homeDir), keychainService,
  ]);
  const references = [...coordinatorSecrets, ...implementerSettings]
    .flatMap((value) => value ? [value, ...value.split(/\r?\n/)] : []);
  const privateValues = [...new Set(references)].filter((value) => value.length >= 4)
    .sort((a, b) => b.length - a.length);
  return (text: string) => privateValues.reduce((result, value) => result.replaceAll(value, '***'), text);
}

async function runCheck(
  context: CliRoutesContext,
  res: Response,
  repo: string,
  subscription: Subscription | null,
  coordinator: CoordinatorBackend | undefined,
  implementers: Team['implementers'],
  namedAccounts: Subscription[] = [],
): Promise<void> {
  const baseEnv = context.getBaseEnv();
  const homeDir = baseEnv.HOME || os.homedir();
  if (namedAccounts.length) {
    const capability = await context.runImpl(['capabilities', '--json'], { cwd: repo, timeoutMs: 5_000 });
    if (!supportsImplementerRouteCli(capability)) {
      res.status(502).json({ error: UPDATE_IMPL });
      return;
    }
  }
  const env = subscription
    ? buildChildEnv(baseEnv, subscription, {
      path: await context.getPath(),
      homeDir,
    })
    : { ...baseEnv, PATH: await context.getPath() };
  env.AI_COORDINATOR = coordinator ?? '';
  applyImplementerRouteEnv(env, implementers);
  if (env.CODEX_BIN === undefined && implementers.some(({ backend }) => backend === 'codex')) {
    try {
      const binary = resolveCodexBinary();
      await fs.access(binary, fs.constants.X_OK);
      if ((await fs.stat(binary)).isFile()) env.CODEX_BIN = binary;
    } catch {
    }
  }
  const result = await context.runImpl(['check', '--repo', repo], { cwd: repo, env, timeoutMs: CHECK_TIMEOUT_MS });
  const redact = diagnosticRedactor(subscription, namedAccounts, homeDir);
  if (result.error || (result.code !== 0 && result.code !== 2 && result.code !== 4)) {
    res.status(502).json(cliFailure({
      ...result, stdout: redact(result.stdout), stderr: redact(result.stderr), error: result.error && redact(result.error),
    }));
    return;
  }
  const check = parseSetupCheck(result.stdout, result.stderr, result.code, namedAccounts, redact);
  if (check.exitCode === 0 && !namedAccounts.every((account) => check.backends.some(
    (backend) => backend.backend === account.backend && backend.subscriptionId === account.id,
  ))) {
    res.status(502).json({ error: 'The impl check did not confirm the selected accounts. Update ai-orchestrator CLI and try again.' });
    return;
  }
  res.json(check);
}

export function registerSetupRoutes(app: Express, context: CliRoutesContext): void {
  app.get('/api/cli/setup', (_req, res) => {
    res.json({ firstLaunch: context.firstLaunch });
  });

  app.post('/api/cli/setup/check', async (req, res) => {
    if (!isAllowedOrigin(req.get('origin'), context.getPort())) {
      res.status(403).json({ error: 'Forbidden origin.' });
      return;
    }
    const repo = await findCliRepo(context, req.body?.repo);
    if (!repo) {
      res.status(400).json({ error: 'Choose a discovered repository.' });
      return;
    }
    if (repo.isGitRepo === false) {
      res.status(400).json({ error: 'Setup check requires a Git repository.' });
      return;
    }
    const requested: unknown = req.body?.team;
    const selectedTeam = requested == null ? null : parseTeam(requested);
    if (requested != null && !selectedTeam) {
      res.status(400).json({ error: 'Invalid team for setup check.' });
      return;
    }
    const settings = await context.readSettings();
    const savedTeam = settings.lastTeamByRepo[repo.path] ?? settings.lastTeam;
    const team = requested === undefined ? parseTeam(savedTeam) : selectedTeam;
    const sub = team ? resolveCoordinatorSubscription(settings.subscriptions, team.coordinator) : null;
    if (team?.coordinator.subscriptionId !== undefined && (!sub || !sub.enabled)) {
      res.status(400).json({ error: 'The selected coordinator subscription is unavailable.' });
      return;
    }
    if (sub && sub.backend !== team?.coordinator.backend) {
      res.status(400).json({ error: 'Choose a subscription for this coordinator.' });
      return;
    }
    const implementers = team?.implementers ?? ACTIVE_BACKENDS.map((backend) => ({ backend, maxEffort: null }));
    const named = new Set<string>();
    try {
      for (const route of resolveImplementerRoutes(implementers, settings.subscriptions)) {
        if (route.subscriptionId !== null) named.add(route.subscriptionId);
      }
    } catch (err) {
      if (!(err instanceof ImplementerRouteError)) throw err;
      res.status(400).json({ error: err.message });
      return;
    }
    const namedAccounts = settings.subscriptions.filter((account) => named.has(account.id));
    await runCheck(context, res, repo.path, sub, team?.coordinator.backend, implementers, namedAccounts);
  });

  app.post('/api/subscriptions/:id/test', async (req, res) => {
    if (!isAllowedOrigin(req.get('origin'), context.getPort())) {
      res.status(403).json({ error: 'Forbidden origin.' });
      return;
    }
    const settings = await context.readSettings();
    const sub = settings.subscriptions.find((subscription) => subscription.id === req.params.id);
    if (!sub) {
      res.status(404).json({ error: 'Subscription not found.' });
      return;
    }
    if (sub.backend !== 'opencode' && sub.backend !== 'deepseek') {
      res.status(400).json({ error: 'Use the coordinator eligibility check for this subscription.' });
      return;
    }
    if (!sub.enabled) {
      res.status(400).json({ error: 'Enable this subscription before checking its implementer account.' });
      return;
    }
    const requested: unknown = req.body?.repo;
    const repos = requested === undefined
      ? (await context.listRepos()).filter((entry) => entry.isGitRepo !== false)
      : [];
    const repo = requested === undefined
      ? repos.find((entry) => entry.path === settings.lastRepo) ?? repos[0]
      : await findCliRepo(context, requested);
    if (!repo) {
      res.status(400).json({ error: requested === undefined
        ? 'Add a repository under an allowed root, then try again.'
        : 'Choose a discovered repository.' });
      return;
    }
    if (repo.isGitRepo === false) {
      res.status(400).json({ error: 'Setup check requires a Git repository.' });
      return;
    }
    await runCheck(context, res, repo.path, null, undefined, [
      { backend: sub.backend, subscriptionId: sub.id, maxEffort: null },
    ], [sub]);
  });
}
