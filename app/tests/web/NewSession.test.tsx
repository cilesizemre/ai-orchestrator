import path from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadCatalog } from '../../server/catalog/catalog.js';
import { defaultSettings } from '../../server/settings/settingsStore.js';
import { cliCommand } from '../../shared/catalog.js';
import type { ProfileDefaults } from '../../shared/launchPreview.js';
import type { RepoInfo, SessionMeta, SessionProfile, Settings, Subscription, Team } from '../../shared/types.js';
import { NewSession } from '../../web/newSession/NewSession.js';
import { SessionPanel } from '../../web/panel/SessionPanel.js';
import { useAppStore } from '../../web/state/store.js';
import { wsClient } from '../../web/state/wsClient.js';

const repo: RepoInfo = { path: '/tmp/discovered repo', root: '/tmp', name: 'Example', branch: 'main', dirty: 0 };
const rememberedTeam: Team = {
  coordinator: { backend: 'agy', model: 'neon', effort: 'low', mode: 'auto', subscriptionId: 'agy-work' },
  implementers: [{ backend: 'agy', maxEffort: null }],
};

function subscription(id: string, backend: Subscription['backend'], models: string[] | null = null): Subscription {
  return { id, name: id, backend, enabled: true, isDefault: id === backend, configDir: null, preLaunchCommand: null, env: {}, models, showQuota: false };
}

function renderNewSession(
  savedTeam = rememberedTeam,
  lastTeamByRepo = { [repo.path]: savedTeam },
  openSession = vi.fn(),
  sessionProfiles: Settings['sessionProfiles'] = {},
) {
  useAppStore.setState({ settings: {
    ...defaultSettings(), lastRepo: repo.path, lastTeam: savedTeam, lastTeamByRepo, sessionProfiles,
    subscriptions: [
      subscription('agy-work', 'agy', ['neon']), subscription('agy', 'agy'),
      subscription('opencode', 'opencode'), subscription('opencode-work', 'opencode'), subscription('codex', 'codex'),
    ],
  } });
  function Harness() {
    const [team, setTeam] = useState<Team | null>(null);
    return <>
      <NewSession rightOpen onToggleRight={vi.fn()} onSessionCreated={openSession} onTeamPreviewChange={setTeam} />
      <SessionPanel sessionId={null} onClose={vi.fn()} newSessionTeam={team} />
    </>;
  }
  render(<Harness />);
}

function respond(body: object, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function mockRequests(
  profile: (name: string | null) => Promise<Response>,
  preview: (body: object) => Response | Promise<Response>,
  repos = [repo],
  names: string[] = [],
) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    const request = new URL(String(url), 'http://localhost');
    switch (request.pathname) {
      case '/api/catalog': return respond(await loadCatalog(path.resolve(import.meta.dirname, '../../..')));
      case '/api/repos': return respond(repos);
      case '/api/cli/profiles': return profile(request.searchParams.get('profile'));
      case '/api/cli/profile-names': return respond({ names });
      case '/api/cli/launch-preview': return preview(JSON.parse(String(options?.body)));
      case '/api/cli/setup': return respond({ firstLaunch: false });
      case '/api/settings': {
        const settings = useAppStore.getState().settings ?? defaultSettings();
        const patch = options?.method === 'PUT' ? JSON.parse(String(options.body)) : {};
        return respond({ ...settings, ...patch });
      }
      default: return respond({ ok: true });
    }
  });
}

afterEach(() => {
  cleanup();
  useAppStore.setState(useAppStore.getInitialState(), true);
  vi.restoreAllMocks();
});

describe('New Session launch profiles', () => {
  it('waits for repository discovery and profile resolution before allowing a Codex selection', async () => {
    const catalog = await loadCatalog(path.resolve(import.meta.dirname, '../../..'));
    let finishDiscovery!: (response: Response) => void;
    const discovery = new Promise<Response>((resolve) => { finishDiscovery = resolve; });
    let finishProfile!: (response: Response) => void;
    const profile = new Promise<Response>((resolve) => { finishProfile = resolve; });
    const fetch = mockRequests(() => profile, () => respond({ routes: [], warnings: [] }));
    const usualRequests = fetch.getMockImplementation()!;
    fetch.mockImplementation(async (url, options) => {
      if (url === '/api/catalog') return respond(catalog);
      if (url === '/api/repos') return discovery;
      return usualRequests(url, options);
    });
    const send = vi.spyOn(wsClient, 'send').mockReturnValue('request-id');

    await act(async () => renderNewSession());
    expect(screen.queryByLabelText('Coordinator subscription')).toBeNull();

    await act(async () => finishDiscovery(respond([repo])));
    expect((screen.getByLabelText('Repository') as HTMLSelectElement).value).toBe(repo.path);
    expect(screen.getByText('Loading profile defaults…')).toBeTruthy();
    expect(screen.queryByLabelText('Coordinator subscription')).toBeNull();

    await act(async () => finishProfile(respond({ coordinatorBackend: 'agy' })));
    const coordinator = screen.getByLabelText('Coordinator subscription') as HTMLSelectElement;
    fireEvent.change(coordinator, { target: { value: 'codex' } });
    expect(coordinator.value).toBe('codex');
    expect((screen.getByLabelText('Coordinator model') as HTMLSelectElement).value).toBe('sol');
    const prompt = screen.getByRole('textbox', { name: 'What should we do?' });
    fireEvent.change(prompt, { target: { value: 'Start Codex in the discovered repository' } });
    fireEvent.keyDown(prompt, { key: 'Enter' });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.create',
      repo: repo.path,
      team: expect.objectContaining({ coordinator: expect.objectContaining({ backend: 'codex', model: 'sol' }) }),
    }));
  });

  it('makes the remembered team editable after profile resolution fails', async () => {
    mockRequests(async () => respond({ error: 'CLI unavailable' }, 502), () => respond({ routes: [], warnings: [] }));
    renderNewSession();

    expect(await screen.findByText('Profile defaults unavailable.', { exact: false })).toBeTruthy();
    const coordinator = screen.getByLabelText('Coordinator subscription') as HTMLSelectElement;
    expect(coordinator.value).toBe('agy-work');
    fireEvent.change(coordinator, { target: { value: 'codex' } });
    expect((screen.getByLabelText('Coordinator model') as HTMLSelectElement).value).toBe('sol');
  });

  it('previews the current coordinator and reloads the selected repo’s remembered team', async () => {
    const otherRepo = { ...repo, path: '/tmp/another-repo', name: 'Another repo' };
    const otherTeam: Team = { ...rememberedTeam, implementers: [{ backend: 'opencode', maxEffort: 'high' }] };
    mockRequests(async () => respond({}), () => respond({ routes: [], warnings: [] }), [repo, otherRepo]);
    renderNewSession(rememberedTeam, { [repo.path]: rememberedTeam, [otherRepo.path]: otherTeam });

    expect(screen.getByText('Describe a task to start.')).toBeTruthy();
    const coordinator = await screen.findByLabelText('Coordinator subscription');
    fireEvent.change(coordinator, { target: { value: 'codex' } });
    expect(screen.getByTestId('active-team-preview').textContent).toContain('Codex');
    expect(useAppStore.getState().settings?.lastTeam?.coordinator.backend).toBe('agy');

    fireEvent.change(screen.getByLabelText('Repository'), { target: { value: otherRepo.path } });
    await waitFor(() => expect(screen.getByTestId('active-team-preview').textContent).toContain('OpenCode'));
    expect(screen.getByTestId('active-team-preview').textContent).toContain('Agy');
    expect(screen.getByTestId('active-team-preview').textContent).not.toContain('Codex');
    expect((screen.getByLabelText('Coordinator subscription') as HTMLSelectElement).value).toBe('agy-work');
  });

  it('waits for profile defaults before starting, overrides remembered values and sends subsequent edits', async () => {
    let resolveProfile!: (value: Response) => void;
    const profile = new Promise<Response>((resolve) => { resolveProfile = resolve; });
    const preview = vi.fn((body: object) => respond({
      command: cliCommand((body as { team: Team }).team, undefined, '/fixture/store'),
      routes: [{ backend: 'opencode', transport: 'impl run' }], warnings: ['A real launch warning.'],
    }));
    mockRequests(() => profile, preview);
    const send = vi.spyOn(wsClient, 'send').mockReturnValue('request-id');
    renderNewSession();
    await screen.findByText('Loading profile defaults…');
    expect(screen.queryByTestId('active-team-preview')).toBeNull();
    const prompt = screen.getByRole('textbox', { name: 'What should we do?' });
    fireEvent.change(prompt, { target: { value: 'Fix preview behavior' } });
    fireEvent.keyDown(prompt, { key: 'Enter' });
    expect(send).not.toHaveBeenCalled();

    const defaults: ProfileDefaults = {
      coordinatorBackend: 'agy', model: 'carbon', mode: 'plan',
      implementers: [{ backend: 'opencode', maxEffort: 'high', allowFixed: true }, { backend: 'deepseek', maxEffort: null }],
    };
    await act(async () => resolveProfile(respond(defaults)));
    expect(screen.getByText('Team defaults from profile')).toBeTruthy();
    expect(screen.getByText('Profile defaults changed the team. Review it, then press Enter or select Start.')).toBeTruthy();
    expect(send).not.toHaveBeenCalled();
    expect(screen.getByText('Enable a subscription for deepseek to use it as an implementer from the profile.')).toBeTruthy();
    expect((screen.getByLabelText('Coordinator subscription') as HTMLSelectElement).value).toBe('agy');
    expect((screen.getByLabelText('Coordinator model') as HTMLSelectElement).value).toBe('carbon');
    expect((screen.getByLabelText('Coordinator effort') as HTMLSelectElement).value).toBe('low');
    const summary = screen.getByTestId('active-team-preview');
    expect(summary.textContent).toContain('carbon · low');
    expect(summary.textContent).toContain('OpenCode');
    expect((await screen.findByTestId('cli-command')).textContent).toContain('--implementor opencode:high+fixed --coordinator-model carbon');
    expect(await screen.findByText('opencode · impl run')).toBeTruthy();
    expect(screen.getByText('A real launch warning.')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Coordinator model'), { target: { value: 'neon' } });
    expect(summary.textContent).toContain('neon · low');
    fireEvent.keyDown(prompt, { key: 'Enter' });
    expect(send).toHaveBeenCalledWith({
      type: 'session.create', repo: repo.path, choice: { kind: 'worktree' }, prompt: 'Fix preview behavior',
      team: { coordinator: { backend: 'agy', subscriptionId: 'agy', model: 'neon', effort: 'low', mode: 'plan' },
        implementers: [{ backend: 'opencode', maxEffort: 'high', allowFixed: true }] },
    });
  });

  it('applies a named profile and keeps Start available if the terminal preview fails', async () => {
    const profile = vi.fn(async (name: string | null) => respond({ coordinatorBackend: 'agy', ...(name ? { model: 'carbon' } : {}) }));
    mockRequests(profile, () => respond({ code: 2, error: 'Install the terminal CLI.' }, 502), [repo], ['Cheap run']);
    renderNewSession();
    await screen.findByLabelText('Coordinator model');
    fireEvent.click(screen.getByRole('button', { name: 'Session profile Manual' }));
    fireEvent.click(await within(screen.getByRole('group', { name: 'CLI Profiles' })).findByRole('button', { name: 'Cheap run' }));
    expect(await screen.findByText('Team defaults from profile Cheap run')).toBeTruthy();
    expect(profile).toHaveBeenCalledWith('Cheap run');
    expect(screen.queryByTestId('cli-command')).toBeNull();
    fireEvent.change(screen.getByRole('textbox', { name: 'What should we do?' }), { target: { value: 'Use the named profile' } });
    await waitFor(() => expect(screen.getByText(/ai exited with 2.*Install the terminal CLI/)).toBeTruthy());
    expect((screen.getByRole('button', { name: '⏎ Start' }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: /^Fold/ }));
    const terminal = screen.getByText('Terminal preview').closest('details');
    expect(terminal?.open).toBe(false);
    expect(terminal?.querySelector('code')).toBeNull();
  });

  it('does not show an unchecked or stale named Terminal command across team and repository changes', async () => {
    const otherRepo = { ...repo, path: '/tmp/other-terminal-repo', name: 'Other terminal repo' };
    const otherTeam: Team = {
      ...rememberedTeam, implementers: [{ backend: 'opencode', maxEffort: 'high' }],
    };
    const previews: Array<{ team: Team; respond: (value: Response) => void }> = [];
    const preview = vi.fn((request: object) => new Promise<Response>((resolve) => {
      previews.push({ team: (request as { team: Team }).team, respond: resolve });
    }));
    mockRequests(async () => respond({ coordinatorBackend: 'agy' }), preview, [repo, otherRepo]);
    renderNewSession(rememberedTeam, { [repo.path]: rememberedTeam, [otherRepo.path]: otherTeam });
    await screen.findByLabelText('Coordinator effort');

    const returnCommand = async (index: number): Promise<string> => {
      const result = previews[index]!;
      const command = cliCommand(result.team, undefined, '/fixture/verified store');
      await act(async () => result.respond(respond({ command, routes: [], warnings: [] })));
      return command;
    };

    await waitFor(() => expect(preview).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('cli-command')).toBeNull();
    const first = await returnCommand(0);
    expect(screen.getByTestId('cli-command').textContent).toBe(first);

    fireEvent.change(screen.getByLabelText('Coordinator effort'), { target: { value: 'medium' } });
    expect(screen.queryByTestId('cli-command')).toBeNull();
    await waitFor(() => expect(preview).toHaveBeenCalledTimes(2));

    fireEvent.change(screen.getByLabelText('Repository'), { target: { value: otherRepo.path } });
    expect(screen.queryByTestId('cli-command')).toBeNull();
    await waitFor(() => expect(preview).toHaveBeenCalledTimes(3));
    await returnCommand(1);
    expect(screen.queryByTestId('cli-command')).toBeNull();
    const latest = await returnCommand(2);
    expect(screen.getByTestId('cli-command').textContent).toBe(latest);
    expect(latest).toContain('--implementor opencode:high');
  });

  it('distinguishes equal profile names and ignores a delayed CLI result after switching to a saved team', async () => {
    let resolveCliProfile!: (response: Response) => void;
    const pendingCli = new Promise<Response>((resolve) => { resolveCliProfile = resolve; });
    const profile = vi.fn(async (name: string | null) => name
      ? pendingCli
      : respond({ coordinatorBackend: 'agy' }));
    mockRequests(profile, () => respond({ routes: [], warnings: [] }), [repo], ['Work']);
    const send = vi.spyOn(wsClient, 'send').mockReturnValue('request-id');
    const coordinator = { ...rememberedTeam.coordinator, subscriptionId: 'agy-work' };
    const savedImplementers: Team['implementers'] = [
      { backend: 'opencode', maxEffort: 'high', allowFixed: true },
      { backend: 'codex', maxEffort: null },
    ];
    renderNewSession(rememberedTeam, undefined, undefined, {
      work: { name: 'Work', coordinator, implementers: savedImplementers },
    });

    const initial = await screen.findByRole('button', { name: 'Session profile Manual' });
    fireEvent.keyDown(initial, { key: 'ArrowDown' });
    const manual = screen.getByRole('button', { name: 'Manual Repository defaults' });
    expect(document.activeElement).toBe(manual);
    fireEvent.keyDown(manual, { key: 'Escape' });
    expect(document.activeElement).toBe(initial);
    expect(initial.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(initial);
    fireEvent.click(await within(screen.getByRole('group', { name: 'CLI Profiles' })).findByRole('button', { name: 'Work' }));

    await waitFor(() => expect(profile).toHaveBeenCalledWith('Work'));
    const prompt = screen.getByRole('textbox', { name: 'What should we do?' });
    fireEvent.change(prompt, { target: { value: 'Use the saved work chain' } });
    fireEvent.keyDown(prompt, { key: 'Enter' });
    expect(send).not.toHaveBeenCalled();

    const cliTrigger = screen.getByRole('button', { name: 'Session profile Work CLI profile' });
    fireEvent.click(cliTrigger);
    const saved = within(screen.getByRole('group', { name: 'Session Profiles' })).getByRole('button', { name: /^Work/ });
    fireEvent.click(saved);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Session profile Work' }));
    expect(screen.getByTestId('implementer-row-opencode')).toBeTruthy();
    expect(screen.getByTestId('implementer-row-codex')).toBeTruthy();

    await act(async () => resolveCliProfile(respond({
      coordinatorBackend: 'codex', coordinator: 'codex',
      implementers: [{ backend: 'agy', maxEffort: null }],
    })));
    expect(screen.queryByTestId('implementer-row-agy')).toBeNull();
    expect(send).not.toHaveBeenCalled();
    fireEvent.keyDown(prompt, { key: 'Enter' });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.create',
      team: { coordinator, implementers: savedImplementers },
    }));
  });

  it('blocks the chosen CLI profile when it can no longer resolve and can return to Manual', async () => {
    const profile = vi.fn(async (name: string | null) => name
      ? respond({ error: 'Unknown profile' }, 502)
      : respond({ coordinatorBackend: 'agy' }));
    mockRequests(profile, () => respond({ routes: [], warnings: [] }), [repo], ['Deleted profile']);
    const send = vi.spyOn(wsClient, 'send').mockReturnValue('request-id');
    renderNewSession();
    fireEvent.click(await screen.findByRole('button', { name: 'Session profile Manual' }));
    fireEvent.click(await within(screen.getByRole('group', { name: 'CLI Profiles' })).findByRole('button', { name: 'Deleted profile' }));
    expect(await screen.findByText('Profile defaults unavailable. Unknown profile')).toBeTruthy();
    expect(screen.getByText('Choose another profile or Manual.')).toBeTruthy();
    const start = screen.getByRole('button', { name: '⏎ Start' }) as HTMLButtonElement;
    const prompt = screen.getByRole('textbox', { name: 'What should we do?' });
    fireEvent.change(prompt, { target: { value: 'Launch on the chosen profile' } });
    expect(start.disabled).toBe(true);
    fireEvent.keyDown(prompt, { key: 'Enter' });
    expect(send).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Session profile Deleted profile CLI profile' }));
    fireEvent.click(screen.getByRole('button', { name: 'Manual Repository defaults' }));
    await waitFor(() => expect(start.disabled).toBe(false));
    expect(send).not.toHaveBeenCalled();
  });

  it('does not launch a remembered account when the repository profile account fails validation', async () => {
    mockRequests(async (name) => name
      ? respond({ coordinatorBackend: 'agy', coordinatorSubscriptionId: 'agy' })
      : respond({ code: 2, error: 'Cannot select coordinator account.', profileBlocked: true }, 502),
    () => respond({ routes: [], warnings: [] }), [repo], ['Available']);
    const send = vi.spyOn(wsClient, 'send').mockReturnValue('request-id');
    renderNewSession();
    expect(await screen.findByText(/Cannot select coordinator account/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open Subscriptions' })).toBeTruthy();
    const prompt = screen.getByRole('textbox', { name: 'What should we do?' });
    fireEvent.change(prompt, { target: { value: 'Only use the requested account' } });
    expect((screen.getByRole('button', { name: '⏎ Start' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(prompt, { key: 'Enter' });
    expect(send).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Session profile Manual' }));
    fireEvent.click(await within(screen.getByRole('group', { name: 'CLI Profiles' })).findByRole('button', { name: 'Available' }));
    expect(await screen.findByText('Team defaults from profile Available')).toBeTruthy();
    fireEvent.keyDown(prompt, { key: 'Enter' });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      team: expect.objectContaining({ coordinator: expect.objectContaining({ subscriptionId: 'agy' }) }),
    }));
  });

  it('previews and launches a CLI profile with two named accounts in order', async () => {
    const implementers: Team['implementers'] = [
      { backend: 'opencode', subscriptionId: 'opencode-work', maxEffort: 'medium', allowFixed: true },
      { backend: 'opencode', subscriptionId: 'opencode', maxEffort: 'high' },
    ];
    const defaults: ProfileDefaults = {
      coordinatorBackend: 'agy', coordinatorSubscriptionId: 'agy', implementers,
    };
    const preview = vi.fn(() => respond({
      routes: [
        { backend: 'opencode', subscriptionId: 'opencode-work', accountName: 'Work', transport: 'impl run' },
        { backend: 'opencode', subscriptionId: 'opencode', accountName: 'Personal', transport: 'impl run' },
      ],
      warnings: [],
    }));
    mockRequests(async (name) => respond(name ? defaults : { coordinatorBackend: 'agy' }), preview, [repo], ['Work']);
    const send = vi.spyOn(wsClient, 'send').mockReturnValue('request-id');
    renderNewSession();
    fireEvent.click(await screen.findByRole('button', { name: 'Session profile Manual' }));
    fireEvent.click(await within(screen.getByRole('group', { name: 'CLI Profiles' })).findByRole('button', { name: 'Work' }));
    expect(await screen.findByText('Team defaults from profile Work')).toBeTruthy();
    expect((screen.getByLabelText('Coordinator subscription') as HTMLSelectElement).value).toBe('agy');
    expect(await screen.findByText('OpenCode · Work · impl run')).toBeTruthy();
    expect(screen.getByText('OpenCode · Personal · impl run')).toBeTruthy();
    const prompt = screen.getByRole('textbox', { name: 'What should we do?' });
    fireEvent.change(prompt, { target: { value: 'Try accounts in order' } });
    fireEvent.keyDown(prompt, { key: 'Enter' });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.create',
      team: expect.objectContaining({ coordinator: expect.objectContaining({ subscriptionId: 'agy' }), implementers }),
    }));
  });

  it('blocks launch when a remembered named implementer disappears until the user replaces it', async () => {
    mockRequests(async () => respond({ coordinatorBackend: 'agy' }), () => respond({ routes: [], warnings: [] }));
    const send = vi.spyOn(wsClient, 'send').mockReturnValue('request-id');
    renderNewSession({ ...rememberedTeam, implementers: [{ backend: 'opencode', subscriptionId: 'gone', maxEffort: 'high' }] });
    const route = within(await screen.findByTestId('implementer-row-opencode@gone'));
    expect(route.getByText(/OpenCode · gone is unavailable/)).toBeTruthy();
    const prompt = screen.getByRole('textbox', { name: 'What should we do?' });
    fireEvent.change(prompt, { target: { value: 'Use the existing account' } });
    const start = screen.getByRole('button', { name: '⏎ Start' }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    fireEvent.keyDown(prompt, { key: 'Enter' });
    expect(send).not.toHaveBeenCalled();

    fireEvent.change(route.getByLabelText('OpenCode · gone account'), { target: { value: 'opencode-work' } });
    expect(start.disabled).toBe(false);
    fireEvent.keyDown(prompt, { key: 'Enter' });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      team: expect.objectContaining({ implementers: [{ backend: 'opencode', subscriptionId: 'opencode-work', maxEffort: 'high' }] }),
    }));
  });

  it('starts a coordinator-only session without sending a placeholder implementer to the desktop launch', async () => {
    const preview = vi.fn(() => respond({ routes: [], warnings: [] }));
    const send = vi.spyOn(wsClient, 'send').mockReturnValue('request-id');
    mockRequests(async () => respond({ coordinatorBackend: 'agy' }), preview);
    renderNewSession({ ...rememberedTeam, implementers: [] });
    expect(await screen.findByText('Terminal ai requires at least one implementer.')).toBeTruthy();
    const prompt = screen.getByRole('textbox', { name: 'What should we do?' });
    fireEvent.change(prompt, { target: { value: 'Ask the coordinator' } });
    fireEvent.keyDown(prompt, { key: 'Enter' });
    expect(preview).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ team: { ...rememberedTeam, implementers: [] } }));
  });

  it('keeps the draft across a remount and when the server rejects the start', async () => {
    mockRequests(async () => respond({ coordinatorBackend: 'agy' }), () => respond({ routes: [], warnings: [] }));
    const send = vi.spyOn(wsClient, 'send').mockReturnValue('create-1');
    renderNewSession();
    fireEvent.change(await screen.findByRole('textbox', { name: 'What should we do?' }), { target: { value: 'Keep me' } });
    cleanup();

    renderNewSession();
    const prompt = await screen.findByRole('textbox', { name: 'What should we do?' }) as HTMLTextAreaElement;
    expect(prompt.value).toBe('Keep me');
    const start = screen.getByRole('button', { name: '⏎ Start' }) as HTMLButtonElement;
    await waitFor(() => expect(start.disabled).toBe(false));
    fireEvent.click(start);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'session.create', prompt: 'Keep me' }));
    expect(prompt.disabled).toBe(true);

    act(() => useAppStore.getState().handleServerEvent({
      type: 'command.error', requestId: 'create-1', message: 'Checkout is already in use',
    }));
    expect(prompt.value).toBe('Keep me');
    expect(prompt.disabled).toBe(false);
    expect(screen.getByTestId('new-session-error').textContent).toContain('Checkout is already in use');
  });

  it('quick-saves an explicit empty chain and reuses the profile ID on retry', async () => {
    const fetch = mockRequests(async () => respond({ coordinatorBackend: 'agy' }), () => respond({ routes: [], warnings: [] }));
    const usualRequests = fetch.getMockImplementation()!;
    const patches: Array<{ sessionProfiles: Record<string, SessionProfile> }> = [];
    let finishSave!: (response: Response) => void;
    const pendingSave = new Promise<Response>((resolve) => { finishSave = resolve; });
    fetch.mockImplementation(async (url, options) => {
      if (url !== '/api/settings' || options?.method !== 'PUT') return usualRequests(url, options);
      const patch = JSON.parse(String(options.body)) as (typeof patches)[number];
      patches.push(patch);
      if (patches.length === 1) return pendingSave;
      return respond({ ...useAppStore.getState().settings, sessionProfiles: patch.sessionProfiles });
    });
    renderNewSession({ ...rememberedTeam, implementers: [] });
    fireEvent.click(await screen.findByRole('button', { name: 'Save as session profile…' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Save as session profile' }));
    const name = dialog.getByRole('textbox', { name: 'Profile name' });
    const save = dialog.getByRole('button', { name: 'Save' });
    fireEvent.change(name, { target: { value: 'Solo' } });
    fireEvent.click(save);
    fireEvent.submit(save.closest('form')!);
    expect(patches).toHaveLength(1);
    const [profileId] = Object.keys(patches[0]!.sessionProfiles);
    expect(patches[0]?.sessionProfiles[profileId!]).toEqual({
      name: 'Solo', coordinator: rememberedTeam.coordinator, implementers: [],
    });

    await act(async () => finishSave(respond({ error: 'Could not reach the app server.' }, 503)));
    expect(dialog.getByRole('alert').textContent).toBe('Could not reach the app server.');
    fireEvent.change(name, { target: { value: '  Solo work  ' } });
    expect(dialog.queryByRole('alert')).toBeNull();
    fireEvent.click(save);

    expect(await screen.findByRole('button', { name: 'Session profile Solo work' })).toBeTruthy();
    expect(patches).toHaveLength(2);
    expect(patches[1]).toEqual({
      sessionProfiles: { [profileId!]: { name: 'Solo work', coordinator: rememberedTeam.coordinator, implementers: [] } },
    });
  });
});

describe('New Session repository setup', () => {
  it('uses the current checkout when worktrees are outside the allowed roots and preserves the requested worktree', async () => {
    const limited = { ...repo, root: repo.path, worktreeAllowed: false };
    const allowed = { ...repo, path: '/tmp/other-repo', name: 'Other', worktreeAllowed: true };
    const fetch = mockRequests(async () => respond({}), () => respond({ routes: [], warnings: [] }), [limited, allowed]);
    const usualRequests = fetch.getMockImplementation()!;
    const requestedRepos: Array<string | null> = [];
    fetch.mockImplementation(async (url, options) => {
      const request = new URL(String(url), 'http://localhost');
      if (request.pathname === '/api/repos/worktree-slug') {
        requestedRepos.push(request.searchParams.get('repo'));
        return respond({ path: '../.ai-worktrees/other-repo-saved-worktree', suggestion: null });
      }
      return usualRequests(url, options);
    });
    const send = vi.spyOn(wsClient, 'send').mockReturnValue('request-id');
    renderNewSession();
    await screen.findByLabelText('Coordinator model');

    const selection = screen.getByLabelText('Repository');
    const checkout = screen.getByLabelText('Checkout') as HTMLSelectElement;
    const newWorktree = screen.getByRole('option', { name: 'New worktree' }) as HTMLOptionElement;
    expect(checkout.value).toBe('current');
    expect(newWorktree.disabled).toBe(true);
    expect(document.getElementById(checkout.getAttribute('aria-describedby') ?? '')?.textContent).toContain('allowed workspace roots');

    fireEvent.change(selection, { target: { value: allowed.path } });
    expect(checkout.value).toBe('worktree');
    expect(newWorktree.disabled).toBe(false);
    fireEvent.change(screen.getByLabelText('Worktree slug'), { target: { value: 'saved-worktree' } });
    await waitFor(() => expect(requestedRepos).toEqual([allowed.path]));
    fireEvent.change(selection, { target: { value: limited.path } });
    expect(checkout.value).toBe('current');
    expect(screen.queryByLabelText('Worktree slug')).toBeNull();
    fireEvent.change(selection, { target: { value: allowed.path } });
    expect((screen.getByLabelText('Worktree slug') as HTMLInputElement).value).toBe('saved-worktree');
    fireEvent.change(selection, { target: { value: limited.path } });

    const prompt = screen.getByRole('textbox', { name: 'What should we do?' });
    fireEvent.change(prompt, { target: { value: 'Use the allowed checkout' } });
    const start = screen.getByRole('button', { name: '⏎ Start' }) as HTMLButtonElement;
    await waitFor(() => expect(start.disabled).toBe(false));
    fireEvent.click(start);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.create', repo: limited.path, choice: { kind: 'current' },
    }));
    expect(requestedRepos).not.toContain(limited.path);
  });

  it('shows the effective roots path and disabled Start reason in browser mode, and refreshes without clearing the draft', async () => {
    const fetch = mockRequests(async () => respond({}), () => respond({ routes: [], warnings: [] }));
    const usualRequests = fetch.getMockImplementation()!;
    let list: RepoInfo[] = [];
    fetch.mockImplementation(async (url, options) => {
      if (url === '/api/repos') return respond(list);
      if (url === '/api/repos/setup') return respond({ rootsFile: '/fixture/custom roots', canChooseFolder: false });
      return usualRequests(url, options);
    });
    renderNewSession();

    const setup = await screen.findByRole('region', { name: 'Repository setup' });
    expect(await within(setup).findByText('/fixture/custom roots')).toBeTruthy();
    expect(setup.textContent).toContain('one absolute folder path per line');
    expect(setup.textContent).toContain('Implementers can only run in repositories under folders you allow.');
    expect(within(setup).queryByRole('button', { name: /Choose a folder/ })).toBeNull();
    const start = screen.getByRole('button', { name: '⏎ Start' }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    expect(document.getElementById(start.getAttribute('aria-describedby') ?? '')?.textContent).toBe('Pick a repository.');
    const prompt = screen.getByRole('textbox', { name: 'What should we do?' }) as HTMLTextAreaElement;
    fireEvent.change(prompt, { target: { value: 'Keep this task after setup' } });
    list = [repo];
    fireEvent.click(within(setup).getByRole('button', { name: 'Refresh repositories' }));
    await waitFor(() => expect((screen.getByLabelText('Repository') as HTMLSelectElement).value).toBe(repo.path));
    expect(prompt.value).toBe('Keep this task after setup');
  });

  it('shows a taken worktree relative path and its owning session, and keeps generated names available', async () => {
    const fetch = mockRequests(async () => respond({}), () => respond({ routes: [], warnings: [] }));
    const usualRequests = fetch.getMockImplementation()!;
    fetch.mockImplementation(async (url, options) => {
      const request = new URL(String(url), 'http://localhost');
      if (request.pathname === '/api/repos/worktree-slug') {
        const slug = request.searchParams.get('slug');
        expect(request.searchParams.get('repo')).toBe(repo.path);
        return respond({ path: '../.ai-worktrees/discovered repo-' + slug, suggestion: slug === 'fix-bug' ? 'fix-bug-2' : null });
      }
      return usualRequests(url, options);
    });
    const owner: SessionMeta = {
      id: 'owned', title: 'Retry billing safely', repo: repo.path,
      checkout: { kind: 'worktree', repo: repo.path, path: '/tmp/.ai-worktrees/discovered repo-fix-bug', branch: 'ai/fix-bug', base: 'main' },
      team: rememberedTeam, mode: 'auto', acpSessionId: null, status: 'idle',
      createdAt: '2026-11-30T12:00:00.000Z', updatedAt: '2026-11-30T12:00:00.000Z', doneAt: null,
    };
    useAppStore.setState({ sessions: { [owner.id]: owner } });
    const openSession = vi.fn();
    const send = vi.spyOn(wsClient, 'send').mockReturnValue('request-id');
    renderNewSession(rememberedTeam, undefined, openSession);

    await screen.findByLabelText('Coordinator model');
    const prompt = screen.getByRole('textbox', { name: 'What should we do?' });
    fireEvent.change(prompt, { target: { value: 'Fix bug' } });
    const slug = screen.getByLabelText('Worktree slug') as HTMLInputElement;
    fireEvent.change(slug, { target: { value: 'fix-bug' } });
    expect(await screen.findByText('is used by Retry billing safely.', { exact: false })).toBeTruthy();
    expect(screen.getByText('../.ai-worktrees/discovered repo-fix-bug')).toBeTruthy();
    const start = screen.getByRole('button', { name: '⏎ Start' }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    expect(slug.getAttribute('aria-invalid')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Open session' }));
    expect(openSession).toHaveBeenCalledWith(owner.id);
    fireEvent.click(screen.getByRole('button', { name: 'Use fix-bug-2' }));
    expect(slug.value).toBe('fix-bug-2');
    expect(screen.queryByRole('button', { name: 'Open session' })).toBeNull();

    fireEvent.change(slug, { target: { value: '' } });
    expect(slug.placeholder).toBe('fix-bug');
    fireEvent.click(start);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ choice: { kind: 'worktree' }, prompt: 'Fix bug' }));
  });

  it('discards a delayed collision response after the explicit name changes', async () => {
    const fetch = mockRequests(async () => respond({}), () => respond({ routes: [], warnings: [] }));
    const usualRequests = fetch.getMockImplementation()!;
    let release!: (response: Response) => void;
    const delayed = new Promise<Response>((resolve) => { release = resolve; });
    let queriedOld = false;
    let queriedNew = false;
    fetch.mockImplementation(async (url, options) => {
      const request = new URL(String(url), 'http://localhost');
      if (request.pathname === '/api/repos/worktree-slug') {
        if (request.searchParams.get('slug') === 'old') {
          queriedOld = true;
          return delayed;
        }
        queriedNew = true;
        return respond({ path: '../.ai-worktrees/new', suggestion: 'new-2' });
      }
      return usualRequests(url, options);
    });
    renderNewSession();

    await screen.findByLabelText('Coordinator model');
    const slug = screen.getByLabelText('Worktree slug') as HTMLInputElement;
    fireEvent.change(slug, { target: { value: 'old' } });
    await waitFor(() => expect(queriedOld).toBe(true));
    fireEvent.change(slug, { target: { value: 'new' } });
    await waitFor(() => expect(queriedNew).toBe(true));
    expect(await screen.findByRole('button', { name: 'Use new-2' })).toBeTruthy();
    await act(async () => release(respond({ path: '../.ai-worktrees/old', suggestion: 'old-2' })));
    expect(screen.queryByRole('button', { name: 'Use old-2' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Use new-2' })).toBeTruthy();
  });

  it('starts in a plain folder chosen from the repository dropdown and preserves the draft', async () => {
    const plain: RepoInfo = {
      path: '/tmp/plain-folder', root: '/tmp/plain-folder', name: 'plain-folder',
      branch: '', dirty: 0, isGitRepo: false, worktreeAllowed: false,
    };
    const fetch = mockRequests(async () => respond({}), () => respond({ routes: [], warnings: [] }), [repo]);
    const usualRequests = fetch.getMockImplementation()!;
    const chooseRequests: Array<RequestInit | undefined> = [];
    fetch.mockImplementation(async (url, options) => {
      if (url === '/api/repos/setup') return respond({ rootsFile: '/fixture/roots', canChooseFolder: true, roots: ['/tmp'] });
      if (url === '/api/repos/choose-folder') {
        chooseRequests.push(options);
        return respond({ folder: plain.path, repos: [repo, plain], roots: ['/tmp', plain.path] });
      }
      return usualRequests(url, options);
    });
    const send = vi.spyOn(wsClient, 'send').mockReturnValue('request-id');
    renderNewSession();
    await screen.findByLabelText('Coordinator model');

    const prompt = screen.getByRole('textbox', { name: 'What should we do?' });
    fireEvent.change(prompt, { target: { value: 'Work in a plain folder' } });
    const selection = screen.getByLabelText('Repository') as HTMLSelectElement;
    expect(await within(selection).findByRole('option', { name: 'Choose folder…' })).toBeTruthy();
    fireEvent.change(selection, { target: { value: '__choose_folder__' } });
    await waitFor(() => expect(chooseRequests).toHaveLength(1));
    expect(chooseRequests[0]?.method).toBe('POST');
    await waitFor(() => expect(selection.value).toBe(plain.path));
    expect(within(selection).getByRole('option', { name: 'plain-folder (folder)' })).toBeTruthy();
    const checkout = screen.getByLabelText('Checkout') as HTMLSelectElement;
    expect(checkout.value).toBe('current');
    expect(within(checkout).getByRole('option', { name: 'Current folder' })).toBeTruthy();
    const newWorktree = screen.getByRole('option', { name: 'New worktree' }) as HTMLOptionElement;
    expect(newWorktree.disabled).toBe(true);
    expect(document.getElementById(checkout.getAttribute('aria-describedby') ?? '')?.textContent).toContain('This folder is not a Git repository.');
    expect((screen.getByRole('textbox', { name: 'What should we do?' }) as HTMLTextAreaElement).value).toBe('Work in a plain folder');

    const start = screen.getByRole('button', { name: '⏎ Start' }) as HTMLButtonElement;
    await waitFor(() => expect(start.disabled).toBe(false));
    fireEvent.click(start);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.create', repo: plain.path, choice: { kind: 'current' }, prompt: 'Work in a plain folder',
    }));

    fireEvent.change(selection, { target: { value: repo.path } });
    expect((screen.getByRole('option', { name: 'New worktree' }) as HTMLOptionElement).disabled).toBe(false);
  });

  it('keeps the current repository and draft when choosing a folder fails', async () => {
    const fetch = mockRequests(async () => respond({}), () => respond({ routes: [], warnings: [] }), [repo]);
    const usualRequests = fetch.getMockImplementation()!;
    fetch.mockImplementation(async (url, options) => {
      if (url === '/api/repos/setup') return respond({ rootsFile: '/fixture/roots', canChooseFolder: true, roots: ['/tmp'] });
      if (url === '/api/repos/choose-folder') return respond({ error: 'No folder was chosen.' }, 400);
      return usualRequests(url, options);
    });
    renderNewSession();
    await screen.findByLabelText('Coordinator model');

    const prompt = screen.getByRole('textbox', { name: 'What should we do?' });
    fireEvent.change(prompt, { target: { value: 'Keep this draft' } });
    const selection = screen.getByLabelText('Repository') as HTMLSelectElement;
    await within(selection).findByRole('option', { name: 'Choose folder…' });
    fireEvent.change(selection, { target: { value: '__choose_folder__' } });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('No folder was chosen.');
    expect(selection.value).toBe(repo.path);
    expect((screen.getByRole('textbox', { name: 'What should we do?' }) as HTMLTextAreaElement).value).toBe('Keep this draft');
  });
});
