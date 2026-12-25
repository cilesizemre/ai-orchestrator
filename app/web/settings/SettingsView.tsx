import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import {
  defaultNotificationSettings,
  type NotificationEvents,
  type NotificationWhen,
  type Theme,
} from '../../shared/types.js';
import { useAppStore } from '../state/store.js';
import { PermissionRules } from './PermissionRules.js';
import { SetupCheck } from './SetupCheck.js';
import { SessionProfilesSettings } from './SessionProfilesSettings.js';
import { StagesView } from './StagesView.js';
import { SubscriptionsSettings } from './SubscriptionsSettings.js';
import { ToggleSwitch } from './ToggleSwitch.js';
import { UsageView } from './UsageView.js';
import { WorkspaceRootsSettings } from './WorkspaceRootsSettings.js';
import { SETTINGS_TABS, type SettingsTab } from './settingsNavigation.js';
import { apiFetch } from '../state/serverAuth.js';

export { settingsTabFromHash, type SettingsTab } from './settingsNavigation.js';

const NOTIFICATION_EVENT_ITEMS: ReadonlyArray<{
  key: keyof NotificationEvents;
  label: string;
  description: string;
}> = [
  {
    key: 'permission',
    label: 'Permission needed',
    description: 'When an agent requests approval.',
  },
  {
    key: 'turnFinished',
    label: 'Turn finished',
    description: 'When a running session finishes and becomes idle.',
  },
  {
    key: 'turnError',
    label: 'Turn failed / error',
    description: 'When a running session stops with an error or disconnects.',
  },
  {
    key: 'stageFinished',
    label: 'Stage finished',
    description: 'When an implementer stage finishes successfully.',
  },
  {
    key: 'stageNeedsYou',
    label: 'Stage needs you',
    description: 'When a stage needs attention, including when every pick is out of quota.',
  },
];

const NOTIFICATION_WHEN_OPTIONS: ReadonlyArray<{
  value: NotificationWhen;
  label: string;
}> = [
  { value: 'unfocused', label: 'When app is unfocused' },
  { value: 'inactive-session', label: 'When unfocused or in another session' },
  { value: 'always', label: 'Always' },
];

type TestNotificationState = 'idle' | 'sending' | 'sent' | { error: string };
const TEST_NOTIFICATION_ERROR = 'Failed to send test notification.';

const TAB_KEY_STEPS: Readonly<Record<string, number>> = {
  ArrowDown: 1,
  ArrowUp: -1,
};

function GeneralSettings() {
  const settings = useAppStore((state) => state.settings);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const [rootsVersion, setRootsVersion] = useState(0);

  const theme: Theme = settings?.theme ?? 'dark';
  const sessionActionPrefs = settings?.sessionActionPrefs;
  const hasRememberedChoices = Boolean(sessionActionPrefs?.markDone || sessionActionPrefs?.delete);
  const rememberedParts: string[] = [];
  if (sessionActionPrefs?.markDone) {
    rememberedParts.push(
      `Mark as done: ${sessionActionPrefs.markDone.removeWorktree ? 'remove worktree' : 'keep worktree'}`,
    );
  }
  if (sessionActionPrefs?.delete) {
    rememberedParts.push(
      `Delete: ${sessionActionPrefs.delete.removeWorktree ? 'remove worktree' : 'keep worktree'}`,
    );
  }
  const rememberedSummary =
    rememberedParts.length > 0 ? rememberedParts.join(' · ') : 'No remembered choices.';

  const handleThemeChange = (nextTheme: Theme): void => {
    if (nextTheme === theme) {
      return;
    }
    void updateSettings({ theme: nextTheme });
  };

  return (
    <div className="flex flex-col gap-6">
      <section className="space-y-2.5">
        <div className="text-[11px] uppercase tracking-[0.06em] text-dim">Theme</div>
        <div className="flex items-center justify-between gap-4 rounded-[12px] border border-line bg-panel px-4 py-3">
          <div>
            <div className="text-[13.5px] font-medium text-text">Appearance</div>
            <div className="text-[12px] text-muted">Choose dark or light colors.</div>
          </div>
          <div className="inline-flex rounded-[9px] border border-line2 bg-panel2 p-0.5">
            <button
              type="button"
              aria-pressed={theme === 'dark'}
              onClick={() => handleThemeChange('dark')}
              className={`rounded-[7px] px-3 py-1 text-[12.5px] font-medium ${
                theme === 'dark' ? 'bg-win text-text' : 'text-muted hover:text-text'
              }`}
            >
              Dark
            </button>
            <button
              type="button"
              aria-pressed={theme === 'light'}
              onClick={() => handleThemeChange('light')}
              className={`rounded-[7px] px-3 py-1 text-[12.5px] font-medium ${
                theme === 'light' ? 'bg-win text-text' : 'text-muted hover:text-text'
              }`}
            >
              Light
            </button>
          </div>
        </div>
      </section>

      <section className="space-y-2.5">
        <div className="text-[11px] uppercase tracking-[0.06em] text-dim">Session actions</div>
        <div className="flex items-center justify-between gap-4 rounded-[12px] border border-line bg-panel px-4 py-3">
          <div>
            <div className="text-[13.5px] font-medium text-text">Remembered choices</div>
            <div className="text-[12px] text-muted">{rememberedSummary}</div>
          </div>
          <button
            type="button"
            disabled={!hasRememberedChoices}
            onClick={() => void updateSettings({ sessionActionPrefs: {} })}
            className="shrink-0 rounded-[8px] border border-line2 bg-panel2 px-3 py-1.5 text-[12px] font-medium text-text hover:border-accent disabled:cursor-not-allowed disabled:opacity-50"
          >
            Reset remembered choices
          </button>
        </div>
      </section>
      <WorkspaceRootsSettings onRootsChange={() => setRootsVersion((version) => version + 1)} />
      <SetupCheck refreshKey={rootsVersion} />
    </div>
  );
}

function NotificationSettings() {
  const settings = useAppStore((state) => state.settings);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const whenLabelId = useId();
  const [testState, setTestState] = useState<TestNotificationState>('idle');

  const notifications = settings?.notifications ?? defaultNotificationSettings();

  const handleWhenChange = (nextWhen: NotificationWhen): void => {
    if (nextWhen === notifications.when) {
      return;
    }
    void updateSettings({ notifications: { when: nextWhen } });
  };

  const handleSendTestNotification = async (): Promise<void> => {
    setTestState('sending');
    try {
      const response = await apiFetch('/api/notifications/test', { method: 'POST' });
      if (response.ok) {
        setTestState('sent');
        return;
      }
      const result = (await response.json().catch(() => null)) as { error?: unknown } | null;
      setTestState({ error: typeof result?.error === 'string' ? result.error : TEST_NOTIFICATION_ERROR });
    } catch {
      setTestState({ error: TEST_NOTIFICATION_ERROR });
    }
  };

  return (
    <section className="space-y-2.5">
      <div className="text-[11px] uppercase tracking-[0.06em] text-dim">Notifications</div>
      <div className="divide-y divide-line rounded-[12px] border border-line bg-panel">
        <div className="px-4 py-3">
          <ToggleSwitch
            label="Enable notifications"
            description="Show desktop notifications for session events."
            checked={notifications.enabled}
            onChange={(next) => void updateSettings({ notifications: { enabled: next } })}
          />
        </div>

        <div className="space-y-3 px-4 py-3">
          <div
            className={`text-[11px] uppercase tracking-[0.06em] text-dim ${
              !notifications.enabled ? 'opacity-50' : ''
            }`}
          >
            Notify on
          </div>
          {NOTIFICATION_EVENT_ITEMS.map((item) => (
            <ToggleSwitch
              key={item.key}
              label={item.label}
              description={item.description}
              checked={notifications.events[item.key]}
              disabled={!notifications.enabled}
              onChange={(next) =>
                void updateSettings({ notifications: { events: { [item.key]: next } } })
              }
            />
          ))}
        </div>

        <div className="space-y-2.5 px-4 py-3">
          <div className={!notifications.enabled ? 'opacity-50' : undefined}>
            <div id={whenLabelId} className="text-[13.5px] font-medium text-text">
              When to notify
            </div>
            <div className="text-[12px] text-muted">
              Choose when desktop notifications should be shown.
            </div>
          </div>
          <div
            role="group"
            aria-labelledby={whenLabelId}
            className={`inline-flex flex-wrap rounded-[9px] border border-line2 bg-panel2 p-0.5 ${
              !notifications.enabled ? 'opacity-50' : ''
            }`}
          >
            {NOTIFICATION_WHEN_OPTIONS.map((option) => {
              const active = notifications.when === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  disabled={!notifications.enabled}
                  aria-pressed={active}
                  onClick={() => handleWhenChange(option.value)}
                  className={`rounded-[7px] px-3 py-1 text-[12.5px] font-medium disabled:cursor-not-allowed ${
                    active ? 'bg-win text-text' : 'text-muted enabled:hover:text-text'
                  }`}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="px-4 py-3">
          <ToggleSwitch
            label="Play sound"
            description="Play the system notification sound."
            checked={notifications.sound}
            disabled={!notifications.enabled}
            onChange={(next) => void updateSettings({ notifications: { sound: next } })}
          />
        </div>

        <div className="flex items-center justify-between gap-4 px-4 py-3">
          <div className={!notifications.enabled ? 'opacity-50' : undefined}>
            <div className="text-[13.5px] font-medium text-text">Test notification</div>
            <div className="text-[12px] text-muted">
              Send an immediate desktop notification to verify macOS permissions and Focus settings.
            </div>
            {(testState === 'sent' || typeof testState === 'object') && (
              <div
                role="status"
                aria-live="polite"
                className={`mt-1 text-[12px] ${testState === 'sent' ? 'text-ok' : 'text-err'}`}
              >
                {testState === 'sent'
                  ? 'Test notification sent. If it doesn’t appear, check macOS Notifications and Focus settings.'
                  : testState.error}
              </div>
            )}
          </div>
          <button
            type="button"
            disabled={!notifications.enabled || testState === 'sending'}
            onClick={() => void handleSendTestNotification()}
            className="shrink-0 rounded-[8px] border border-line2 bg-panel2 px-3 py-1.5 text-[12px] font-medium text-text hover:border-accent disabled:cursor-not-allowed disabled:opacity-50"
          >
            Send test notification
          </button>
        </div>
      </div>
    </section>
  );
}

function PermissionSettings() {
  const settings = useAppStore((state) => state.settings);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const rules = settings?.permissionRules ?? [];

  const handleDeleteRule = (id: string): void => {
    void updateSettings({
      permissionRules: rules.filter((rule) => rule.id !== id),
    });
  };

  return (
    <section className="space-y-2.5">
      <div className="text-[11px] uppercase tracking-[0.06em] text-dim">Permission rules</div>
      <PermissionRules rules={rules} onDelete={handleDeleteRule} />
    </section>
  );
}

function SettingsTabContent({ tab, stagesRepo, onStagesRepoChange }: {
  tab: SettingsTab;
  stagesRepo?: string;
  onStagesRepoChange?: (repo: string) => void;
}) {
  switch (tab) {
    case 'general':
      return <GeneralSettings />;
    case 'subscriptions':
      return <SubscriptionsSettings />;
    case 'session-profiles':
      return <SessionProfilesSettings />;
    case 'notifications':
      return <NotificationSettings />;
    case 'permissions':
      return <PermissionSettings />;
    case 'stages':
      return <StagesView initialRepo={stagesRepo} onRepoChange={onStagesRepoChange} />;
    case 'usage':
      return <UsageView />;
  }
}

export interface SettingsViewProps {
  onClose: () => void;
  rightOpen?: boolean;
  onToggleRight?: () => void;
  initialTab?: SettingsTab;
  onTabChange?: (tab: SettingsTab) => void;
  stagesRepo?: string;
  onStagesRepoChange?: (repo: string) => void;
}

export function SettingsView({
  onClose, rightOpen, onToggleRight, initialTab = 'general', onTabChange, stagesRepo, onStagesRepoChange,
}: SettingsViewProps) {
  const loadSettings = useAppStore((state) => state.loadSettings);
  const baseId = useId();
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const tabRefs = useRef<Partial<Record<SettingsTab, HTMLButtonElement | null>>>({});

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const tabId = (tab: SettingsTab): string => `${baseId}-tab-${tab}`;
  const panelId = (tab: SettingsTab): string => `${baseId}-panel-${tab}`;
  const selectTab = (tab: SettingsTab): void => {
    if (tab === activeTab) return;
    setActiveTab(tab);
    onTabChange?.(tab);
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    const step = TAB_KEY_STEPS[event.key];
    if (step === undefined) {
      return;
    }
    event.preventDefault();
    const index = SETTINGS_TABS.findIndex((tab) => tab.id === activeTab);
    const next = SETTINGS_TABS[(index + step + SETTINGS_TABS.length) % SETTINGS_TABS.length];
    if (next) {
      selectTab(next.id);
      tabRefs.current[next.id]?.focus();
    }
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-win">
      <header className="flex h-[52px] shrink-0 items-center gap-2 border-b border-line px-[18px]">
        <h1 className="m-0 text-[14px] font-semibold text-text">Settings</h1>
        <span className="flex-1" />
        {onToggleRight && (
          <button
            type="button"
            data-testid="toggle-right-panel"
            onClick={onToggleRight}
            aria-pressed={Boolean(rightOpen)}
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] ${
              rightOpen
                ? 'border-accent/50 bg-panel2 text-text'
                : 'border-line text-muted hover:text-text'
            }`}
          >
            <span
              data-testid="summary-status-dot"
              className="h-2 w-2 rounded-full bg-dim"
              aria-hidden="true"
            />
            <span>Summary</span>
          </button>
        )}
        <button
          type="button"
          onClick={onClose}
          className="rounded-[8px] border border-line2 bg-panel2 px-2.5 py-1 text-[12px] text-muted hover:text-text"
        >
          Close
        </button>
      </header>

      <div className="flex min-h-0 flex-1">
        <nav className="w-[180px] shrink-0 border-r border-line px-3 py-6">
          <div role="tablist" aria-label="Settings sections" aria-orientation="vertical" className="flex flex-col gap-0.5">
            {SETTINGS_TABS.map((tab) => {
              const selected = tab.id === activeTab;
              return (
                <button
                  key={tab.id}
                  ref={(node) => {
                    tabRefs.current[tab.id] = node;
                  }}
                  type="button"
                  role="tab"
                  id={tabId(tab.id)}
                  aria-selected={selected}
                  aria-controls={panelId(tab.id)}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => selectTab(tab.id)}
                  onKeyDown={handleTabKeyDown}
                  className={`rounded-[8px] px-3 py-1.5 text-left text-[13px] font-medium ${
                    selected ? 'bg-panel2 text-text' : 'text-muted hover:bg-panel hover:text-text'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
        </nav>

        <div className="min-h-0 flex-1 overflow-y-auto py-6">
          <div
            role="tabpanel"
            id={panelId(activeTab)}
            aria-labelledby={tabId(activeTab)}
            tabIndex={0}
            className={`mx-auto flex w-full flex-col gap-6 px-[22px] focus:outline-none ${activeTab === 'stages' ? 'max-w-[1200px]' : 'max-w-[700px]'}`}
          >
            <SettingsTabContent tab={activeTab} stagesRepo={stagesRepo} onStagesRepoChange={onStagesRepoChange} />
          </div>
        </div>
      </div>
    </div>
  );
}
