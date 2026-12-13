import type { Catalog, CoordinatorCatalog, ModelOption } from '../../shared/catalog.js';
import type { ProfileDefaults } from '../../shared/launchPreview.js';
import {
  allowedModels,
  defaultSubscriptionFor,
  isCoordinatorSubscription,
  resolveCoordinatorSubscription,
} from '../../shared/subscriptions.js';
import { ACTIVE_COORDINATORS, isActiveBackend, isActiveCoordinator } from '../../shared/types.js';
import type {
  Backend,
  CoordinatorBackend,
  CoordinatorMode,
  Effort,
  Settings,
  SessionProfile,
  Subscription,
  Team,
} from '../../shared/types.js';
import { hasEnabledSubscription, namedImplementerProblem } from './implementerSelection.js';

export type CoordinatorSubscription = Subscription & { backend: CoordinatorBackend };

export const ALL_EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

const DEFAULT_IMPLEMENTERS: readonly Backend[] = ['codex', 'opencode', 'agy'];
const FALLBACK_EFFORT: Effort = 'high';

function isEnabledCoordinatorSubscription(sub: Subscription): sub is CoordinatorSubscription {
  return sub.enabled && isCoordinatorSubscription(sub);
}

function hasCoordinatorModel(sub: CoordinatorSubscription, catalog: Catalog): boolean {
  return allowedModels(sub, catalog.coordinators[sub.backend].models).length > 0;
}

function isUsableCoordinatorSubscription(sub: Subscription, catalog: Catalog): sub is CoordinatorSubscription {
  return isEnabledCoordinatorSubscription(sub) && hasCoordinatorModel(sub, catalog);
}

export function enabledCoordinatorSubscriptions(subs: Subscription[], catalog: Catalog): CoordinatorSubscription[] {
  return subs.filter((sub): sub is CoordinatorSubscription => isUsableCoordinatorSubscription(sub, catalog));
}

export function coordinatorModels(sub: Subscription | null, coordCatalog: CoordinatorCatalog): ModelOption[] {
  return sub ? allowedModels(sub, coordCatalog.models) : coordCatalog.models;
}

export function fitEffort(wanted: Effort, model: ModelOption | undefined, fallback: Effort): Effort {
  const efforts = model?.efforts ?? ALL_EFFORTS;
  if (efforts.includes(wanted)) {
    return wanted;
  }
  if (efforts.includes(fallback)) {
    return fallback;
  }
  return efforts[efforts.length - 1] ?? FALLBACK_EFFORT;
}

function fitMode(mode: CoordinatorMode, coordCatalog: CoordinatorCatalog): CoordinatorMode {
  return coordCatalog.modes.some((option) => option.mode === mode) ? mode : coordCatalog.defaultMode;
}

function preferredModel(models: ModelOption[], coordCatalog: CoordinatorCatalog): ModelOption | undefined {
  return models.find((m) => m.alias === coordCatalog.defaultModel) ?? models[0];
}

export function coordinatorFor(
  sub: CoordinatorSubscription,
  catalog: Catalog,
  mode: CoordinatorMode,
): SessionProfile['coordinator'] {
  const coordCatalog = catalog.coordinators[sub.backend];
  const model = preferredModel(coordinatorModels(sub, coordCatalog), coordCatalog);
  return {
    backend: sub.backend,
    model: model?.alias ?? coordCatalog.defaultModel,
    effort: fitEffort(coordCatalog.defaultEffort, model, coordCatalog.defaultEffort),
    mode: fitMode(mode, coordCatalog),
    subscriptionId: sub.id,
  };
}

export function sessionProfileCoordinatorProblem(
  coordinator: Team['coordinator'],
  subs: Subscription[],
  catalog: Catalog,
): string | null {
  if (!isActiveCoordinator(coordinator.backend)) {
    return 'This coordinator is unavailable in this release.';
  }
  const sub = subs.find((entry) => entry.id === coordinator.subscriptionId);
  if (!sub) {
    return 'The coordinator subscription no longer exists.';
  }
  if (sub.backend !== coordinator.backend) {
    return 'The coordinator subscription no longer matches the saved backend.';
  }
  if (!sub.enabled) {
    return `The subscription “${sub.name}” is disabled. You can enable it in Subscriptions.`;
  }
  const coordCatalog = catalog.coordinators[sub.backend];
  const model = coordinatorModels(sub, coordCatalog).find((entry) => entry.alias === coordinator.model);
  if (!model) {
    return `Model “${coordinator.model}” is unavailable for “${sub.name}”.`;
  }
  if (!model.efforts.includes(coordinator.effort)) {
    return `Effort “${coordinator.effort}” is unavailable for “${model.alias}”.`;
  }
  if (!coordCatalog.modes.some((option) => option.mode === coordinator.mode)) {
    return `Mode “${coordinator.mode}” is unavailable for “${sub.name}”.`;
  }
  return null;
}

function fitCoordinator(
  coordinator: Team['coordinator'],
  sub: CoordinatorSubscription,
  catalog: Catalog,
): Team['coordinator'] {
  const coordCatalog = catalog.coordinators[sub.backend];
  const models = coordinatorModels(sub, coordCatalog);
  const model = models.find((m) => m.alias === coordinator.model) ?? models[0];
  return {
    backend: sub.backend,
    model: model?.alias ?? coordinator.model,
    effort: fitEffort(coordinator.effort, model, coordCatalog.defaultEffort),
    mode: fitMode(coordinator.mode, coordCatalog),
    subscriptionId: sub.id,
  };
}

function usableSubscription(
  subs: Subscription[],
  coordinator: Team['coordinator'],
  catalog: Catalog,
): CoordinatorSubscription | null {
  const sub = resolveCoordinatorSubscription(subs, coordinator);
  if (!sub || !isUsableCoordinatorSubscription(sub, catalog) || sub.backend !== coordinator.backend) {
    return null;
  }
  return sub;
}

function fallbackSubscription(
  subs: Subscription[],
  preferred: CoordinatorBackend,
  catalog: Catalog,
): CoordinatorSubscription | null {
  const usable = enabledCoordinatorSubscriptions(subs, catalog);
  const order = [preferred, ...ACTIVE_COORDINATORS.filter((backend) => backend !== preferred)];
  for (const backend of order) {
    const sub = defaultSubscriptionFor(usable, backend);
    if (sub && isEnabledCoordinatorSubscription(sub)) {
      return sub;
    }
  }
  return null;
}

export function defaultTeamFor(subs: Subscription[], catalog: Catalog): Team | null {
  const sub = fallbackSubscription(subs, 'codex', catalog);
  if (!sub) {
    return null;
  }
  return {
    coordinator: coordinatorFor(sub, catalog, catalog.coordinators[sub.backend].defaultMode),
    implementers: DEFAULT_IMPLEMENTERS.filter((backend) => hasEnabledSubscription(subs, backend)).map((backend) => ({
      backend,
      maxEffort: null,
    })),
  };
}

export function normalizeTeam(team: Team, subs: Subscription[], catalog: Catalog): Team | null {
  const implementers = team.implementers.filter((entry) => isActiveBackend(entry.backend));
  const current = usableSubscription(subs, team.coordinator, catalog);
  if (current) {
    return { coordinator: fitCoordinator(team.coordinator, current, catalog), implementers };
  }
  const fallback = fallbackSubscription(subs, team.coordinator.backend, catalog);
  if (!fallback) {
    return null;
  }
  const coordinator =
    fallback.backend === team.coordinator.backend
      ? fitCoordinator(team.coordinator, fallback, catalog)
      : coordinatorFor(fallback, catalog, team.coordinator.mode);
  return { coordinator, implementers };
}

function savedTeamFor(settings: Settings, repo: string): Team | null {
  const repoTeam = Object.hasOwn(settings.lastTeamByRepo, repo) ? settings.lastTeamByRepo[repo] : undefined;
  return repoTeam ?? settings.lastTeam;
}

export function teamForRepo(settings: Settings, repo: string, catalog: Catalog): Team | null {
  const saved = savedTeamFor(settings, repo);
  const normalized = saved ? normalizeTeam(saved, settings.subscriptions, catalog) : null;
  return normalized ?? defaultTeamFor(settings.subscriptions, catalog);
}

function prefer<T>(options: T[], matches: (item: T) => boolean): T[] {
  const preferred = options.filter(matches);
  return preferred.length ? preferred : options;
}

export function applyProfileDefaults(team: Team, profile: ProfileDefaults, subs: Subscription[], catalog: Catalog) {
  const unavailable: string[] = [];
  let applied = false;
  let coordinator = team.coordinator;
  const { model, effort, mode, coordinatorSubscriptionId } = profile;
  if (profile.coordinator !== undefined || coordinatorSubscriptionId !== undefined ||
    model !== undefined || effort !== undefined || mode !== undefined) {
    const backend = profile.coordinatorBackend;
    const coordCatalog = catalog.coordinators[backend];
    const choices = enabledCoordinatorSubscriptions(subs, catalog)
      .filter((sub) => sub.backend === backend && (!coordinatorSubscriptionId || sub.id === coordinatorSubscriptionId))
      .flatMap((sub) => coordinatorModels(sub, coordCatalog).map((option) => ({ sub, option })));
    const profileModels = prefer(choices, ({ option }) => option.alias === model);
    const profileEfforts = prefer(profileModels, ({ option }) => effort !== undefined && option.efforts.includes(effort));
    const rememberedModels = prefer(profileEfforts, ({ option }) => option.alias === coordinator.model);
    const rememberedSubscriptions = prefer(rememberedModels, ({ sub }) => sub.id === coordinator.subscriptionId);
    const preferredSubscriptions = prefer(rememberedSubscriptions, ({ sub }) => sub.isDefault);
    const selected = prefer(preferredSubscriptions, ({ option }) => option.alias === coordCatalog.defaultModel)[0];
    if (!selected) {
      unavailable.push(coordinatorSubscriptionId
        ? `Coordinator subscription ${backend}@${coordinatorSubscriptionId} is unavailable. Check it in Subscriptions or edit the profile.`
        : `Enable a subscription for ${backend} to use its coordinator defaults from the profile.`);
    } else {
      const requested = { backend, model: selected.option.alias, effort: effort ?? coordinator.effort, mode: mode ?? coordinator.mode };
      coordinator = fitCoordinator(requested, selected.sub, catalog);
      if (model !== undefined && coordinator.model !== model) {
        unavailable.push(`Enable ${model} in a ${backend} subscription to use the profile model.`);
      }
      if (effort !== undefined && coordinator.effort !== effort) {
        unavailable.push(`The profile effort ${effort} is unavailable for ${coordinator.model}.`);
      }
      if (mode !== undefined && coordinator.mode !== mode) {
        unavailable.push(`The profile mode ${mode} is unavailable for ${backend}.`);
      }
      applied = profile.coordinator !== undefined || coordinatorSubscriptionId !== undefined || (model !== undefined && coordinator.model === model) ||
        (effort !== undefined && coordinator.effort === effort) || (mode !== undefined && coordinator.mode === mode);
    }
  }

  let implementers = team.implementers;
  if (profile.implementers) {
    const available = profile.implementers.filter((item) => {
      if (item.subscriptionId) {
        const problem = namedImplementerProblem(item, subs);
        if (problem) unavailable.push(problem);
        return true;
      }
      if (hasEnabledSubscription(subs, item.backend)) return true;
      unavailable.push(`Enable a subscription for ${item.backend} to use it as an implementer from the profile.`);
      return false;
    });
    if (available.length > 0) {
      applied = true;
      implementers = available;
    }
  }
  return { team: { coordinator, implementers }, applied, unavailable };
}
