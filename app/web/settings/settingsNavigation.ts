export type SettingsTab = 'general' | 'subscriptions' | 'session-profiles' | 'notifications' | 'permissions' | 'stages' | 'usage';

export const SETTINGS_TABS: ReadonlyArray<{ id: SettingsTab; label: string }> = [
  { id: 'general', label: 'General' },
  { id: 'subscriptions', label: 'Subscriptions' },
  { id: 'session-profiles', label: 'Session Profiles' },
  { id: 'notifications', label: 'Notifications' },
  { id: 'permissions', label: 'Permissions' },
  { id: 'stages', label: 'Stages' },
  { id: 'usage', label: 'Usage' },
];

const SETTINGS_HASH = '#/settings';

export function settingsTabFromHash(hash: string): SettingsTab | null {
  const [route = ''] = hash.split('?');
  if (route === SETTINGS_HASH) return 'general';
  if (!route.startsWith(`${SETTINGS_HASH}/`)) return null;
  const requested = route.slice(SETTINGS_HASH.length + 1);
  return SETTINGS_TABS.find((tab) => tab.id === requested)?.id ?? 'general';
}

export function settingsHash(tab: SettingsTab, repo?: string): string {
  if (tab === 'general') return SETTINGS_HASH;
  const query = tab === 'stages' && repo ? `?${new URLSearchParams({ repo })}` : '';
  return `${SETTINGS_HASH}/${tab}${query}`;
}

export function stagesRepoFromHash(hash: string): string | undefined {
  if (settingsTabFromHash(hash) !== 'stages') return undefined;
  return new URLSearchParams(hash.split('?')[1]).get('repo') ?? undefined;
}
