import { ACTIVE_BACKENDS, type ActiveBackend, type Subscription } from '../../shared/types.js';

const LABELS: Record<ActiveBackend, string> = {
  codex: 'Codex · ChatGPT',
  opencode: 'OpenCode Go',
  agy: 'Antigravity',
  deepseek: 'DeepSeek',
};

function seedEntry(backend: ActiveBackend, name: string): Subscription {
  return {
    id: backend,
    name,
    backend,
    enabled: true,
    isDefault: true,
    configDir: null,
    preLaunchCommand: null,
    env: {},
    models: null,
    showQuota: true,
  };
}

export function seedSubscriptions(): Subscription[] {
  return ACTIVE_BACKENDS.map((backend) => seedEntry(backend, LABELS[backend]));
}

/** One-time provider migration; preserve custom and disabled Codex subscriptions. */
export function addCodexSubscription(subscriptions: Subscription[]): Subscription[] {
  if (subscriptions.some((sub) => sub.backend === 'codex')) {
    return subscriptions;
  }
  const ids = new Set(subscriptions.map((sub) => sub.id));
  const names = new Set(subscriptions.map((sub) => sub.name.toLowerCase()));
  let id = 'codex';
  let name = 'Codex · ChatGPT';
  for (let n = 2; ids.has(id); n += 1) id = `codex-${n}`;
  for (let n = 2; names.has(name.toLowerCase()); n += 1) name = `Codex · ChatGPT ${n}`;
  return [...subscriptions, { ...seedEntry('codex', name), id }];
}
