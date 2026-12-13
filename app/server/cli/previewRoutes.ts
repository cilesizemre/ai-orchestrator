import type { Express } from 'express';
import { cliCommand, cliTeamArgs } from '../../shared/catalog.js';
import {
  IMPLEMENTER_ROUTE_SCHEMA,
  ImplementerRouteError,
  parseImplementerRoutePayload,
  resolveImplementerRoutes,
  type ImplementerRoute,
} from '../../shared/implementerRoutes.js';
import type { LaunchPreview, ProfileDefaults } from '../../shared/launchPreview.js';
import { isSubscriptionId, resolveCoordinatorSubscription } from '../../shared/subscriptions.js';
import { isActiveCoordinator, type Subscription, type Team } from '../../shared/types.js';
import { isAllowedOrigin } from '../security.js';
import { parseTeam } from '../teamInput.js';
import { cliFailure, findCliRepo, type CliRoutesContext } from './context.js';

const RUN_OPTIONS = { timeoutMs: 30_000 };
const MAX_PROFILE_NAME_LENGTH = 200;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validCliValue(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength && !/[\x00-\x1f\x7f]/u.test(value);
}

function profileName(value: unknown): value is string | undefined {
  return value === undefined || validCliValue(value, MAX_PROFILE_NAME_LENGTH);
}

function dryRunArgs(profile: string | undefined): string[] {
  return ['--dry-run', '--json', ...(profile ? ['--profile', profile] : [])];
}

function readPlan(stdout: string): Record<string, unknown> | null {
  try {
    const plan: unknown = JSON.parse(stdout);
    return record(plan) && plan.schema === 1 && plan.dry_run === true ? plan : null;
  } catch {
    return null;
  }
}

function readProfileNames(stdout: string): string[] | null {
  try {
    const listing: unknown = JSON.parse(stdout);
    if (!record(listing) || listing.schema !== 1 || !Array.isArray(listing.names)) return null;
    const names = new Set<string>();
    for (const name of listing.names) {
      if (!validCliValue(name, Infinity)) return null;
      if (name.length <= MAX_PROFILE_NAME_LENGTH) names.add(name);
    }
    return [...names];
  } catch {
    return null;
  }
}

function readLegacyImplementers(plan: Record<string, unknown>): unknown[] | null {
  if (!Array.isArray(plan.chain) || !Array.isArray(plan.limits)) {
    return null;
  }
  const limits = new Map<string, string>();
  for (const limit of plan.limits) {
    const match = typeof limit === 'string' ? /^([a-z]+):(low|medium|high|xhigh|max)(\+fixed)?$/.exec(limit) : null;
    if (!match?.[1] || limits.has(match[1]) || !plan.chain.includes(match[1])) {
      return null;
    }
    limits.set(match[1], `${match[2]}${match[3] ?? ''}`);
  }
  return plan.chain.map((backend: unknown) => {
    const [effort, fixed] = (typeof backend === 'string' ? limits.get(backend) ?? '' : '').split('+');
    return { backend, maxEffort: effort || null, allowFixed: fixed === 'fixed' };
  });
}

function readImplementerRoutes(plan: Record<string, unknown>): ImplementerRoute[] | undefined {
  return 'implementer_routes' in plan
    ? parseImplementerRoutePayload({ schema: IMPLEMENTER_ROUTE_SCHEMA, routes: plan.implementer_routes }).routes
    : undefined;
}

function teamImplementers(routes: ImplementerRoute[]): Team['implementers'] {
  return routes.map(({ backend, subscriptionId, maxEffort, allowFixed }) => ({
    backend, maxEffort,
    ...(allowFixed ? { allowFixed: true } : {}),
    ...(subscriptionId !== null ? { subscriptionId } : {}),
  }));
}

function readDefaults(plan: Record<string, unknown>): ProfileDefaults | null {
  let implementers: unknown[] | null;
  try {
    const routes = readImplementerRoutes(plan);
    implementers = routes ? teamImplementers(routes) : readLegacyImplementers(plan);
  } catch (err) {
    if (err instanceof ImplementerRouteError) return null;
    throw err;
  }
  const subscriptionId = plan.coordinator_subscription_id;
  if (subscriptionId !== undefined && !isSubscriptionId(subscriptionId)) return null;
  const team = parseTeam({
    coordinator: {
      backend: plan.coordinator, model: plan.model_alias, effort: plan.effort, mode: plan.mode,
      subscriptionId,
    },
    implementers,
  });
  if (!team) return null;

  const sources = record(plan.sources) ? plan.sources : {};
  const fromProfile = (key: string): boolean => sources[key] === 'repo profile' || sources[key] === 'named profile';
  const { backend, model, effort, mode } = team.coordinator;
  if (fromProfile('coordinator_subscription') && subscriptionId === undefined) return null;
  return {
    coordinatorBackend: backend,
    ...(fromProfile('coordinator') ? { coordinator: backend } : {}),
    ...(fromProfile('coordinator_subscription') && subscriptionId !== undefined ? { coordinatorSubscriptionId: subscriptionId } : {}),
    ...(fromProfile('coordinator_model') ? { model } : {}),
    ...(fromProfile('coordinator_effort') ? { effort } : {}),
    ...(fromProfile('coordinator_mode') ? { mode } : {}),
    ...(fromProfile('implementor') ? { implementers: team.implementers } : {}),
  };
}

function readPreview(plan: Record<string, unknown>, implementers: ImplementerRoute[] | undefined): LaunchPreview | null {
  if (!Array.isArray(plan.warnings) || !plan.warnings.every((warning) => typeof warning === 'string')) {
    return null;
  }
  if (!Array.isArray(plan.routes) || (implementers && implementers.length !== plan.routes.length)) {
    return null;
  }
  const routes: LaunchPreview['routes'] = [];
  for (const [index, route] of plan.routes.entries()) {
    if (!record(route) || typeof route.backend !== 'string' || typeof route.transport !== 'string') {
      return null;
    }
    const { backend, transport, subscriptionId, accountName } = route;
    const implementer = implementers?.[index];
    if ((implementer && (implementer.backend !== backend || implementer.subscriptionId !== (subscriptionId ?? null)))
      || (subscriptionId !== undefined && (!implementer || !isSubscriptionId(subscriptionId)))
      || (accountName !== undefined && (!isSubscriptionId(subscriptionId) || !validCliValue(accountName, 60)))) {
      return null;
    }
    routes.push({
      backend, transport,
      ...(isSubscriptionId(subscriptionId) ? { subscriptionId } : {}),
      ...(typeof accountName === 'string' ? { accountName } : {}),
    });
  }
  return { routes, warnings: plan.warnings };
}

function validateCoordinatorAccount(coordinator: Team['coordinator'], subscriptions: Subscription[]): string | null {
  const id = coordinator.subscriptionId;
  if (id === undefined) return null;
  if (!isSubscriptionId(id)) return 'Choose a valid coordinator subscription.';
  const sub = resolveCoordinatorSubscription(subscriptions, coordinator);
  if (!sub) return 'The selected coordinator subscription is missing.';
  if (!sub.enabled) return 'The selected coordinator subscription is disabled.';
  if (sub.backend !== coordinator.backend) return 'Choose a subscription for this coordinator.';
  if (sub.models && !sub.models.includes(coordinator.model)) return 'Choose a model allowed by this coordinator subscription.';
  return null;
}

function sameImplementerRoutes(used: ImplementerRoute[], selected: ImplementerRoute[]): boolean {
  return used.length === selected.length && used.every((route, index) => {
    const expected = selected[index];
    return expected?.backend === route.backend && expected.subscriptionId === route.subscriptionId
      && expected.maxEffort === route.maxEffort && expected.allowFixed === route.allowFixed;
  });
}

function missingOption(stderr: string): '--coordinator' | '--implementor' | null {
  const firstLine = stderr.trimStart().split('\n', 1)[0] ?? '';
  const match = /^ai: (--coordinator|--implementor) is required \(valid: [a-z, ]+\)$/.exec(firstLine);
  if (match?.[1] === '--coordinator' || match?.[1] === '--implementor') {
    return match[1];
  }
  return null;
}

function invalidProfileAccount(stderr: string): boolean {
  const match = /^ai: .+: bad value: (?:repo|profile) ".+", key (coordinator_subscription|implementor|coordinator_model), value "(.*)": (.+)$/mu.exec(stderr);
  const [, key, value, reason] = match ?? [];
  if (key === 'coordinator_subscription') return true;
  if (key === 'implementor') return value?.includes('@') === true;
  return key === 'coordinator_model' && reason?.includes(' is not allowed for ') === true && reason.includes('@');
}

async function probeProfile(context: CliRoutesContext, cwd: string, profile: string | undefined, coordinator: string) {
  const args = dryRunArgs(profile);
  const options = { ...RUN_OPTIONS, cwd };
  const added = new Set<string>();
  let result = await context.runAi([...args], options);
  while (result.code === 2 && added.size < 2) {
    const option = missingOption(result.stderr);
    if (!option || added.has(option)) {
      break;
    }
    added.add(option);
    args.push(option, option === '--coordinator' ? coordinator : 'opencode');
    result = await context.runAi([...args], options);
  }
  return result;
}

export function registerPreviewRoutes(app: Express, context: CliRoutesContext): void {
  app.get('/api/cli/profile-names', async (req, res) => {
    const repo = await findCliRepo(context, req.query.repo);
    if (!repo) {
      res.status(400).json({ error: 'Choose a discovered repository.' });
      return;
    }
    const result = await context.runAi(['--list-profiles', '--json'], { ...RUN_OPTIONS, cwd: repo.path });
    if (result.code !== 0) {
      const unsupported = /^ai: unknown option: --list-profiles(?:\r?\n|$)/u.test(result.stderr.trimStart());
      res.status(502).json({
        error: unsupported
          ? 'This ai launcher cannot list profiles. Update ai to use CLI profiles here.'
          : 'Could not list CLI profiles. Check your ai launcher and its profiles file.',
      });
      return;
    }
    const names = readProfileNames(result.stdout);
    if (!names) {
      res.status(502).json({ error: 'The ai launcher returned an invalid profile list. Check your ai installation.' });
      return;
    }
    res.json({ names });
  });

  app.get('/api/cli/profiles', async (req, res) => {
    const { profile, coordinator } = req.query;
    if (!profileName(profile) || (coordinator !== undefined && !isActiveCoordinator(coordinator))) {
      res.status(400).json({ error: 'Enter a valid profile name and coordinator.' });
      return;
    }
    const repo = await findCliRepo(context, req.query.repo);
    if (!repo) {
      res.status(400).json({ error: 'Choose a discovered repository.' });
      return;
    }
    const result = await probeProfile(context, repo.path, profile, coordinator ?? 'codex');
    if (result.code !== 0) {
      if (result.code === 2 && invalidProfileAccount(result.stderr)) {
        res.status(502).json({
          error: 'A CLI profile account is unavailable. Check its configured subscriptions and models.',
          code: result.code,
          profileBlocked: true,
        });
        return;
      }
      res.status(502).json(cliFailure({ ...result, stdout: '' }));
      return;
    }
    const plan = readPlan(result.stdout);
    const defaults = plan && readDefaults(plan);
    if (!defaults) {
      res.status(502).json({ error: 'The ai launcher returned an invalid profile preview. Check your ai installation.' });
      return;
    }
    res.json(defaults);
  });

  app.post('/api/cli/launch-preview', async (req, res) => {
    if (!isAllowedOrigin(req.get('origin'), context.getPort())) {
      res.status(403).json({ error: 'Forbidden origin.' });
      return;
    }
    const body: unknown = req.body;
    const team = record(body) ? parseTeam(body.team) : null;
    if (!record(body) || !profileName(body.profile) || !team || !team.implementers.length ||
        !validCliValue(team.coordinator.model, 128)) {
      res.status(400).json({ error: 'Choose a valid coordinator and at least one implementer for the terminal preview.' });
      return;
    }
    const repo = await findCliRepo(context, body.repo);
    if (!repo) {
      res.status(400).json({ error: 'Choose a discovered repository.' });
      return;
    }
    const namedImplementers = team.implementers.some(({ subscriptionId }) => subscriptionId !== undefined);
    let selectedRoutes: ImplementerRoute[] | undefined;
    if (namedImplementers || team.coordinator.subscriptionId !== undefined) {
      const { subscriptions } = await context.readSettings();
      const coordinatorProblem = validateCoordinatorAccount(team.coordinator, subscriptions);
      if (coordinatorProblem) {
        res.status(400).json({ error: coordinatorProblem });
        return;
      }
      try {
        selectedRoutes = resolveImplementerRoutes(team.implementers, subscriptions);
      } catch (err) {
        if (!(err instanceof ImplementerRouteError)) throw err;
        res.status(400).json({ error: err.message });
        return;
      }
    }
    const result = await context.runAi([...dryRunArgs(body.profile), ...cliTeamArgs(team)], { ...RUN_OPTIONS, cwd: repo.path });
    if (result.code !== 0) {
      res.status(502).json(cliFailure({ ...result, stdout: '' }));
      return;
    }
    const plan = readPlan(result.stdout);
    let preview: LaunchPreview | null = null;
    let commandTeam: Team | undefined;
    if (plan) {
      try {
        const routes = readImplementerRoutes(plan);
        const coordinatorId = plan.coordinator_subscription_id;
        if ((coordinatorId !== undefined && !isSubscriptionId(coordinatorId))
          || (team.coordinator.subscriptionId !== undefined && team.coordinator.subscriptionId !== coordinatorId)
          || (namedImplementers && (!routes || !selectedRoutes || !sameImplementerRoutes(routes, selectedRoutes)))) {
          res.status(502).json({ error: 'The ai launcher did not confirm the selected accounts. Update ai and try again.' });
          return;
        }
        preview = readPreview(plan, routes);
        if (preview && (isSubscriptionId(coordinatorId) || routes?.some((route) => route.subscriptionId !== null))) {
          commandTeam = {
            coordinator: { ...team.coordinator, ...(isSubscriptionId(coordinatorId) ? { subscriptionId: coordinatorId } : {}) },
            implementers: routes ? teamImplementers(routes) : team.implementers,
          };
        }
      } catch (err) {
        if (!(err instanceof ImplementerRouteError)) throw err;
      }
    }
    if (!preview) {
      res.status(502).json({ error: 'The ai launcher returned an invalid dry run. Check your ai installation.' });
      return;
    }
    if (!commandTeam) {
      res.json(preview);
      return;
    }
    if (!context.canonicalDataDir) {
      res.status(502).json({ error: 'The desktop account settings directory is unavailable.' });
      return;
    }
    res.json({ ...preview, command: cliCommand(commandTeam, body.profile, context.canonicalDataDir) });
  });
}
