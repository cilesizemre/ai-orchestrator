import { IMPLEMENTER_ROUTES_ENV, implementerRouteKey, serializeImplementerRoutes } from './implementerRoutes.js';
import type { Backend, CoordinatorBackend, CoordinatorMode, Effort, Team } from './types.js';

export interface ModelOption {
  alias: string;
  id: string;
  efforts: Effort[];
}

export interface ModeOption {
  mode: CoordinatorMode;
  acpId: string;
  label: string;
  description: string;
}

export interface CoordinatorCatalog {
  models: ModelOption[];
  defaultModel: string;
  defaultEffort: Effort;
  modes: ModeOption[];
  defaultMode: CoordinatorMode;
}

export interface ImplementerCatalog {
  models: ModelOption[];
}

export interface Catalog {
  coordinators: Record<CoordinatorBackend, CoordinatorCatalog>;
  implementers: Record<Backend, ImplementerCatalog>;
  scores: Record<string, number>;
}

// Trailing effort suffix on a Claude model id.
const CLAUDE_EFFORT_SUFFIX = /-(low|medium|high|xhigh|max)$/;

function lookupScore(key: string, scores: Record<string, number>): number | null {
  if (!Object.hasOwn(scores, key)) {
    return null;
  }
  const value = scores[key];
  return typeof value === 'number' ? value : null;
}

export function scoreFor(id: string, effort: Effort | null, scores: Record<string, number>): number | null {
  const slash = id.lastIndexOf('/');
  const base = slash === -1 ? id : id.slice(slash + 1);
  if (!base) {
    return null;
  }
  if (effort !== null) {
    const withEffort = lookupScore(`${base}-${effort}`, scores);
    if (withEffort !== null) {
      return withEffort;
    }
  }
  const direct = lookupScore(base, scores);
  if (direct !== null) {
    return direct;
  }
  if (base.startsWith('claude-') && CLAUDE_EFFORT_SUFFIX.test(base)) {
    return lookupScore(base.replace(CLAUDE_EFFORT_SUFFIX, ''), scores);
  }
  return null;
}

const EFFORT_ORDER: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export function bestScoreWithin(id: string, limit: Effort | null, scores: Record<string, number>): number | null {
  const base = id.slice(id.lastIndexOf('/') + 1);
  const cap = limit === null ? EFFORT_ORDER.length - 1 : EFFORT_ORDER.indexOf(limit);
  const variantScores = EFFORT_ORDER.map((effort) => lookupScore(`${base}-${effort}`, scores));
  const bare = lookupScore(base, scores);
  const hasVariants = variantScores.some((score) => score !== null);
  if (!hasVariants || cap === EFFORT_ORDER.length - 1) {
    const candidates = [...variantScores.slice(0, cap + 1), bare].filter((score): score is number => score !== null);
    return candidates.length > 0 ? Math.max(...candidates) : null;
  }
  const within = variantScores.slice(0, cap + 1).filter((score): score is number => score !== null);
  return within.length > 0 ? Math.max(...within) : null;
}

export function acpModeId(catalog: Catalog, backend: CoordinatorBackend, mode: CoordinatorMode): string {
  const entry = catalog.coordinators[backend]?.modes.find((item) => item.mode === mode);
  return entry ? entry.acpId : mode;
}

export function modeFromAcpId(
  catalog: Catalog,
  backend: CoordinatorBackend,
  acpId: string,
): CoordinatorMode | null {
  const entry = catalog.coordinators[backend]?.modes.find((item) => item.acpId === acpId);
  return entry ? entry.mode : null;
}

function implementerArgument(item: Team['implementers'][number]): string {
  const target = implementerRouteKey(item);
  return item.maxEffort ? `${target}:${item.maxEffort}${item.allowFixed ? '+fixed' : ''}` : target;
}

export function implementerChain(implementers: Team['implementers']): string {
  return [...new Set(implementers.map((item) => item.backend))].join(',');
}

export function implementerLimits(implementers: Team['implementers']): string {
  return implementers.filter((item) => item.subscriptionId == null && item.maxEffort !== null).map(implementerArgument).join(',');
}

export function applyImplementerRouteEnv(
  env: Record<string, string | undefined>,
  implementers: Team['implementers'],
): void {
  env.AI_IMPL_CHAIN = implementerChain(implementers);
  env.AI_IMPL_LIMITS = implementerLimits(implementers);
  if (implementers.some((item) => item.subscriptionId !== undefined)) {
    env[IMPLEMENTER_ROUTES_ENV] = serializeImplementerRoutes(
      implementers.map(({ backend, subscriptionId, maxEffort, allowFixed }) => ({
        backend,
        subscriptionId: subscriptionId ?? null,
        maxEffort,
        allowFixed: maxEffort !== null && allowFixed === true,
      })),
    );
  } else {
    delete env[IMPLEMENTER_ROUTES_ENV];
  }
}

export function cliTeamArgs(team: Team): string[] {
  return [
    '--coordinator',
    team.coordinator.backend,
    ...(team.coordinator.subscriptionId !== undefined ? ['--coordinator-subscription', team.coordinator.subscriptionId] : []),
    '--implementor',
    team.implementers.map(implementerArgument).join(','),
    '--coordinator-model',
    team.coordinator.model,
    '--coordinator-effort',
    team.coordinator.effort,
    '--coordinator-mode',
    team.coordinator.mode,
  ];
}

function quoteShellWord(value: string): string {
  return /^[a-zA-Z0-9._,:+@%=/-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
}

export function cliCommand(team: Team, profile?: string, dataDir?: string): string {
  const args = ['ai', ...(profile ? ['--profile', profile] : []), ...cliTeamArgs(team)];
  const assignment = dataDir === undefined ? '' : 'AI_ORCHESTRATOR_DATA_DIR=' + quoteShellWord(dataDir) + ' ';
  return assignment + args.map(quoteShellWord).join(' ');
}
