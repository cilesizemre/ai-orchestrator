import { resolveCoordinatorSubscription } from '../../shared/subscriptions.js';
import type { Backend, SessionMeta, Subscription } from '../../shared/types.js';
export { ACTIVE_BACKENDS } from '../../shared/types.js';

export const BACKEND_LABELS: Record<Backend, string> = {
  claude: 'Claude',
  agy: 'Antigravity',
  opencode: 'OpenCode',
  deepseek: 'DeepSeek',
  codex: 'Codex',
};

export const BACKEND_SWATCH: Record<Backend, string> = {
  claude: 'bg-claude',
  agy: 'bg-agy',
  opencode: 'bg-opencode',
  deepseek: 'bg-deepseek',
  codex: 'bg-codex',
};

const ID_SUFFIX_LENGTH = 8;

function randomIdSuffix(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, ID_SUFFIX_LENGTH);
}

export function newSubscriptionId(backend: Backend, subs: Subscription[]): string {
  const taken = new Set(subs.map((s) => s.id));
  let id = `${backend}-${randomIdSuffix()}`;
  while (taken.has(id)) {
    id = `${backend}-${randomIdSuffix()}`;
  }
  return id;
}

export function blankSubscription(backend: Backend): Subscription {
  return {
    id: '',
    name: '',
    backend,
    enabled: true,
    isDefault: false,
    configDir: null,
    preLaunchCommand: null,
    env: {},
    models: null,
    showQuota: true,
  };
}

export function copyName(name: string, subs: Subscription[]): string {
  const taken = new Set(subs.map((s) => s.name.toLowerCase()));
  const base = `${name} copy`;
  if (!taken.has(base.toLowerCase())) {
    return base;
  }
  let n = 2;
  while (taken.has(`${base} ${n}`.toLowerCase())) {
    n += 1;
  }
  return `${base} ${n}`;
}

export function withDuplicate(subs: Subscription[], sourceId: string): Subscription[] {
  const source = subs.find((s) => s.id === sourceId);
  if (!source) {
    return subs;
  }
  const copy: Subscription = {
    ...source,
    id: newSubscriptionId(source.backend, subs),
    name: copyName(source.name, subs),
    isDefault: false,
    env: { ...source.env },
    models: source.models === null ? null : [...source.models],
  };
  return subs.flatMap((s) => (s.id === sourceId ? [s, copy] : [s]));
}

function clearOtherDefaults(subs: Subscription[], keep: Subscription): Subscription[] {
  return subs.map((s) =>
    s.id !== keep.id && s.backend === keep.backend && s.isDefault ? { ...s, isDefault: false } : s,
  );
}

export function withSubscription(subs: Subscription[], sub: Subscription): Subscription[] {
  const exists = subs.some((s) => s.id === sub.id);
  const list = exists ? subs.map((s) => (s.id === sub.id ? sub : s)) : [...subs, sub];
  return sub.isDefault ? clearOtherDefaults(list, sub) : list;
}

export function withEnabled(subs: Subscription[], id: string, enabled: boolean): Subscription[] {
  return subs.map((s) => (s.id === id ? { ...s, enabled } : s));
}

export function withoutSubscription(subs: Subscription[], id: string): Subscription[] {
  return subs.filter((s) => s.id !== id);
}

export function countSessionsUsing(sessions: SessionMeta[], subs: Subscription[], id: string): number {
  return sessions.filter((session) => resolveCoordinatorSubscription(subs, session.team.coordinator)?.id === id).length;
}

export function configFolderSummary(sub: Subscription): string | null {
  if (sub.backend !== 'claude') {
    return null;
  }
  return sub.configDir ?? '~/.claude';
}
