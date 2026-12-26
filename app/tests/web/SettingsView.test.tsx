import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultNotificationSettings, type Settings, type SettingsPatch } from '../../shared/types.js';
import { SettingsView } from '../../web/settings/SettingsView.js';
import { useAppStore } from '../../web/state/store.js';

function makeSettings(overrides: Partial<Settings> = {}): Settings {
  return {
    lastTeam: null,
    lastRepo: null,
    teamPickerFolded: false,
    theme: 'dark',
    permissionRules: [],
    leftPanelWidth: 260,
    rightPanelWidth: 340,
    sessionActionPrefs: {},
    doneGroupFolded: {},
    notifications: defaultNotificationSettings(),
    subscriptions: [],
    lastTeamByRepo: {},
    sessionProfiles: {},
    ...overrides,
  };
}

beforeEach(() => {
  useAppStore.setState({ settings: null });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function openTab(name: string): void {
  fireEvent.click(screen.getByRole('tab', { name }));
}

describe('SettingsView', () => {
  it('shows General first and switches tabs from the left nav', () => {
    const initial = makeSettings();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(initial), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    useAppStore.setState({ settings: initial });

    render(<SettingsView onClose={vi.fn()} />);

    const tablist = screen.getByRole('tablist', { name: 'Settings sections' });
    const tabs = within(tablist).getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      'General',
      'Subscriptions',
      'Session Profiles',
      'Notifications',
      'Permissions',
      'Stages',
      'Usage',
    ]);
    expect(screen.getByRole('tab', { name: 'General' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tabpanel', { name: 'General' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Dark' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reset remembered choices' })).toBeTruthy();
    expect(screen.queryByRole('switch', { name: 'Enable notifications' })).toBeNull();

    openTab('Permissions');
    expect(screen.getByRole('tab', { name: 'Permissions' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tab', { name: 'General' }).getAttribute('aria-selected')).toBe('false');
    expect(screen.getByText('No saved permission rules.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Dark' })).toBeNull();

    openTab('Subscriptions');
    expect(screen.getByRole('tabpanel', { name: 'Subscriptions' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add subscription' })).toBeTruthy();
  });

  it('marks old rules that no longer work as inactive', () => {
    const createdAt = '2026-11-26T00:00:00.000Z';
    const initial = makeSettings({
      permissionRules: [
        { id: 'r-other', repo: '/work/demo', kind: 'other', pattern: 'Fetch docs', createdAt },
        { id: 'r-mcp', repo: '/work/demo', kind: 'execute', pattern: 'MCP tool', createdAt },
        { id: 'r-run', repo: '/work/demo', kind: 'execute', pattern: 'Run command', createdAt },
        { id: 'r-list', repo: '/work/demo', kind: 'execute', pattern: 'List files', createdAt },
        { id: 'r-net', repo: '/work/demo', kind: 'execute', pattern: 'https network', createdAt },
        { id: 'r-git', repo: '/work/demo', kind: 'execute', pattern: 'git -C /work/demo', createdAt },
        { id: 'r-exec', repo: '/work/demo', kind: 'execute', pattern: 'npm test', createdAt },
        { id: 'r-env', repo: '/work/demo', kind: 'execute', pattern: 'X=1 npm test', createdAt },
        { id: 'r-docker', repo: '/work/demo', kind: 'execute', pattern: 'docker network', createdAt },
        { id: 'r-git-ok', repo: '/work/demo', kind: 'execute', pattern: 'git status', createdAt },
      ],
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(initial), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    useAppStore.setState({ settings: initial });

    render(<SettingsView onClose={vi.fn()} />);
    openTab('Permissions');

    expect(screen.getAllByText('Inactive')).toHaveLength(6);
    for (const [id, pattern] of [
      ['r-other', 'Fetch docs'],
      ['r-mcp', 'MCP tool'],
      ['r-run', 'Run command'],
      ['r-list', 'List files'],
      ['r-net', 'https network'],
      ['r-git', 'git -C /work/demo'],
    ] as const) {
      const row = screen.getByText(pattern).closest('[data-rule-id]') as HTMLElement;
      expect(row.getAttribute('data-rule-id')).toBe(id);
      expect(within(row).getByText('Inactive')).toBeTruthy();
      expect(within(row).getByRole('button', { name: `Delete rule ${pattern}` })).toBeTruthy();
    }
    for (const pattern of ['npm test', 'X=1 npm test', 'docker network', 'git status']) {
      const row = screen.getByText(pattern).closest('[data-rule-id]') as HTMLElement;
      expect(within(row).queryByText('Inactive')).toBeNull();
    }
  });

  it('moves between tabs with the arrow keys', () => {
    const initial = makeSettings();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(initial), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    useAppStore.setState({ settings: initial });

    render(<SettingsView onClose={vi.fn()} />);

    fireEvent.keyDown(screen.getByRole('tab', { name: 'General' }), { key: 'ArrowDown' });
    expect(screen.getByRole('tab', { name: 'Subscriptions' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(screen.getByRole('tab', { name: 'Subscriptions' }), { key: 'ArrowUp' });
    fireEvent.keyDown(screen.getByRole('tab', { name: 'General' }), { key: 'ArrowUp' });
    expect(screen.getByRole('tab', { name: 'Usage' }).getAttribute('aria-selected')).toBe('true');
  });

  it('disables Reset remembered choices when no choices are saved', async () => {
    const initial = makeSettings();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(initial), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    useAppStore.setState({ settings: initial });

    render(<SettingsView onClose={vi.fn()} />);

    const resetButton = screen.getByRole('button', { name: 'Reset remembered choices' });
    expect((resetButton as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('No remembered choices.')).toBeTruthy();
  });

  it('enables Reset remembered choices when prefs exist and sends PUT /api/settings on click', async () => {
    const initial = makeSettings({
      sessionActionPrefs: {
        markDone: { removeWorktree: false },
        delete: { removeWorktree: true },
      },
    });
    const resetSettings = makeSettings({ sessionActionPrefs: {} });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === '/api/settings' && init?.method === 'PUT') {
        return new Response(JSON.stringify(resetSettings), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify(initial), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    useAppStore.setState({ settings: initial });

    render(<SettingsView onClose={vi.fn()} />);

    const resetButton = screen.getByRole('button', { name: 'Reset remembered choices' });
    expect((resetButton as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByText(/Mark as done: keep worktree/)).toBeTruthy();
    expect(screen.getByText(/Delete: remove worktree/)).toBeTruthy();

    fireEvent.click(resetButton);

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/settings',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({ sessionActionPrefs: {} }),
        }),
      );
    });
  });

  it('renders all notification controls with defaults', () => {
    const initial = makeSettings();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(initial), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    useAppStore.setState({ settings: initial });

    render(<SettingsView onClose={vi.fn()} />);
    openTab('Notifications');

    const enableSwitch = screen.getByRole('switch', { name: 'Enable notifications' }) as HTMLInputElement;
    const permissionSwitch = screen.getByRole('switch', { name: 'Permission needed' }) as HTMLInputElement;
    const turnFinishedSwitch = screen.getByRole('switch', { name: 'Turn finished' }) as HTMLInputElement;
    const turnErrorSwitch = screen.getByRole('switch', { name: 'Turn failed / error' }) as HTMLInputElement;
    const stageFinishedSwitch = screen.getByRole('switch', { name: 'Stage finished' }) as HTMLInputElement;
    const stageNeedsYouSwitch = screen.getByRole('switch', { name: 'Stage needs you' }) as HTMLInputElement;
    const soundSwitch = screen.getByRole('switch', { name: 'Play sound' }) as HTMLInputElement;

    expect(enableSwitch.checked).toBe(true);
    expect(enableSwitch.disabled).toBe(false);
    expect(permissionSwitch.checked).toBe(true);
    expect(permissionSwitch.disabled).toBe(false);
    expect(turnFinishedSwitch.checked).toBe(true);
    expect(turnFinishedSwitch.disabled).toBe(false);
    expect(turnErrorSwitch.checked).toBe(true);
    expect(turnErrorSwitch.disabled).toBe(false);
    expect(stageFinishedSwitch.checked).toBe(false);
    expect(stageFinishedSwitch.disabled).toBe(false);
    expect(stageNeedsYouSwitch.checked).toBe(true);
    expect(stageNeedsYouSwitch.disabled).toBe(false);
    expect(soundSwitch.checked).toBe(true);
    expect(soundSwitch.disabled).toBe(false);

    const whenGroup = screen.getByRole('group', { name: 'When to notify' });
    const unfocusedBtn = within(whenGroup).getByRole('button', { name: 'When app is unfocused' }) as HTMLButtonElement;
    const inactiveBtn = within(whenGroup).getByRole('button', {
      name: 'When unfocused or in another session',
    }) as HTMLButtonElement;
    const alwaysBtn = within(whenGroup).getByRole('button', { name: 'Always' }) as HTMLButtonElement;

    expect(unfocusedBtn.getAttribute('aria-pressed')).toBe('false');
    expect(unfocusedBtn.disabled).toBe(false);
    expect(inactiveBtn.getAttribute('aria-pressed')).toBe('true');
    expect(inactiveBtn.disabled).toBe(false);
    expect(alwaysBtn.getAttribute('aria-pressed')).toBe('false');
    expect(alwaysBtn.disabled).toBe(false);

    const testBtn = screen.getByRole('button', { name: 'Send test notification' }) as HTMLButtonElement;
    expect(testBtn.disabled).toBe(false);
  });

  it('sends partial PUT /api/settings payloads when toggling switches and selecting When to notify', async () => {
    let current = makeSettings();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === '/api/settings' && init?.method === 'PUT' && typeof init.body === 'string') {
        const patch = JSON.parse(init.body) as SettingsPatch;
        current = {
          ...current,
          ...patch,
          lastTeamByRepo: current.lastTeamByRepo,
          sessionProfiles: current.sessionProfiles,
          notifications: patch.notifications
            ? {
                ...current.notifications,
                ...patch.notifications,
                events: {
                  ...current.notifications.events,
                  ...patch.notifications.events,
                },
              }
            : current.notifications,
        };
        return new Response(JSON.stringify(current), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify(current), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    useAppStore.setState({ settings: current });
    render(<SettingsView onClose={vi.fn()} />);
    openTab('Notifications');

    fireEvent.click(screen.getByRole('switch', { name: 'Stage finished' }));
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/settings',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({ notifications: { events: { stageFinished: true } } }),
        }),
      );
    });

    fireEvent.click(screen.getByRole('switch', { name: 'Stage needs you' }));
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/settings',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({ notifications: { events: { stageNeedsYou: false } } }),
        }),
      );
    });

    const whenGroup = screen.getByRole('group', { name: 'When to notify' });
    fireEvent.click(within(whenGroup).getByRole('button', { name: 'Always' }));
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/settings',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({ notifications: { when: 'always' } }),
        }),
      );
    });

    fireEvent.click(screen.getByRole('switch', { name: 'Play sound' }));
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/settings',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({ notifications: { sound: false } }),
        }),
      );
    });

    fireEvent.click(screen.getByRole('switch', { name: 'Enable notifications' }));
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/settings',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({ notifications: { enabled: false } }),
        }),
      );
    });
  });

  it('disables all notification sub-controls when notifications.enabled is false', () => {
    const initial = makeSettings({
      notifications: {
        ...defaultNotificationSettings(),
        enabled: false,
      },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(initial), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    useAppStore.setState({ settings: initial });

    render(<SettingsView onClose={vi.fn()} />);
    openTab('Notifications');

    const enableSwitch = screen.getByRole('switch', { name: 'Enable notifications' }) as HTMLInputElement;
    expect(enableSwitch.checked).toBe(false);
    expect(enableSwitch.disabled).toBe(false);

    for (const label of [
      'Permission needed',
      'Turn finished',
      'Turn failed / error',
      'Stage finished',
      'Play sound',
    ]) {
      const toggle = screen.getByRole('switch', { name: label }) as HTMLInputElement;
      expect(toggle.disabled).toBe(true);
    }

    const whenGroup = screen.getByRole('group', { name: 'When to notify' });
    for (const label of [
      'When app is unfocused',
      'When unfocused or in another session',
      'Always',
    ]) {
      const btn = within(whenGroup).getByRole('button', { name: label }) as HTMLButtonElement;
      expect(btn.disabled).toBe(true);
    }

    const testBtn = screen.getByRole('button', { name: 'Send test notification' }) as HTMLButtonElement;
    expect(testBtn.disabled).toBe(true);
  });

  it('sends POST /api/notifications/test and shows confirmation status text on click', async () => {
    const initial = makeSettings();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === '/api/notifications/test' && init?.method === 'POST') {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify(initial), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    useAppStore.setState({ settings: initial });
    render(<SettingsView onClose={vi.fn()} />);
    openTab('Notifications');

    fireEvent.click(screen.getByRole('button', { name: 'Send test notification' }));

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/notifications/test',
        expect.objectContaining({ method: 'POST' }),
      );
    });

    const status = await screen.findByRole('status');
    expect(status.textContent).toBe('Test notification sent. If it doesn’t appear, check macOS Notifications and Focus settings.');
  });

  it('shows the native test notification error and allows a retry', async () => {
    const error = 'System notification permission denied.';
    const initial = makeSettings();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (input === '/api/notifications/test' && init?.method === 'POST') {
        return Response.json({ error }, { status: 500 });
      }
      return Response.json(initial);
    });
    useAppStore.setState({ settings: initial });

    render(<SettingsView onClose={vi.fn()} />);
    openTab('Notifications');

    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Send test notification' });
    fireEvent.click(button);

    expect((await screen.findByRole('status')).textContent).toBe(error);
    expect(button.disabled).toBe(false);
  });

  it('lists, adds and removes workspace folders and refreshes the setup check', async () => {
    const initial = makeSettings();
    const plain = '/tmp/plain-folder';
    const gitRepo = { path: '/tmp/example', root: '/tmp', name: 'example', branch: 'main', dirty: 0 };
    const plainRepo = { path: plain, root: plain, name: 'plain-folder', branch: '', dirty: 0, isGitRepo: false, worktreeAllowed: false };
    let roots = ['/tmp'];
    const repoRequests: string[] = [];
    const chooseRequests: Array<RequestInit | undefined> = [];
    const removeRequests: Array<RequestInit | undefined> = [];
    const json = (body: unknown): Response =>
      new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (url === '/api/repos/setup' && method === 'GET') {
        return json({ rootsFile: '/fixture/roots', canChooseFolder: true, roots });
      }
      if (url === '/api/repos' && method === 'GET') {
        repoRequests.push(url);
        return json(roots.includes(plain) ? [gitRepo, plainRepo] : [gitRepo]);
      }
      if (url === '/api/repos/choose-folder' && method === 'POST') {
        chooseRequests.push(init);
        roots = [...roots, plain];
        return json({ folder: plain, repos: [gitRepo, plainRepo], roots });
      }
      if (url === '/api/repos/roots' && method === 'DELETE') {
        removeRequests.push(init);
        roots = roots.filter((entry) => entry !== plain);
        return json({ roots, repos: [gitRepo] });
      }
      return json(initial);
    });
    useAppStore.setState({ settings: initial });

    render(<SettingsView onClose={vi.fn()} />);

    const section = screen.getByRole('region', { name: 'Workspace folders' });
    await within(section).findByText('/tmp');
    expect(within(section).getByText('Stored in', { exact: false }).textContent).toContain('/fixture/roots');

    const beforeAdd = repoRequests.length;
    fireEvent.click(within(section).getByRole('button', { name: 'Add folder…' }));
    await within(section).findByText(plain);
    expect(chooseRequests).toHaveLength(1);
    expect(chooseRequests[0]?.method).toBe('POST');
    await waitFor(() => expect(repoRequests.length).toBeGreaterThan(beforeAdd));

    const beforeRemove = repoRequests.length;
    fireEvent.click(screen.getByRole('button', { name: `Remove ${plain}` }));
    await waitFor(() => expect(within(section).queryByText(plain)).toBeNull());
    expect(removeRequests).toHaveLength(1);
    expect(removeRequests[0]?.method).toBe('DELETE');
    expect(JSON.parse(String(removeRequests[0]?.body))).toEqual({ folder: plain });
    await waitFor(() => expect(repoRequests.length).toBeGreaterThan(beforeRemove));
  });
});
