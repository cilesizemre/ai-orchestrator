import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultSettings } from '../../server/settings/settingsStore.js';
import type { CliSetupCheck } from '../../shared/cliSetup.js';
import type { Team } from '../../shared/types.js';
import { FirstRunSetupCheck, SetupCheck, SetupCheckResult } from '../../web/settings/SetupCheck.js';
import { useAppStore } from '../../web/state/store.js';

const result: CliSetupCheck = {
  exitCode: 4,
  repository: ['python: /tools/python3 (3.13.1)', 'state: /fixture/state', 'volume: same as the repo (clone)'],
  backends: [{
    backend: 'opencode', ready: false, readiness: 'not ready: credentials missing (exit 4)', transport: 'impl rounds.',
    diagnostics: ['go credentials: missing'], fixes: ['run: opencode auth login'],
  }, {
    backend: 'claude', ready: true, readiness: 'ready through Agent tool subagents', transport: 'Agent tool subagents.',
    diagnostics: [], fixes: [],
  }],
  routes: ['usable: claude'],
  stderr: [],
};

const TEAM: Team = {
  coordinator: { backend: 'claude', model: 'opus', effort: 'high', mode: 'auto' },
  implementers: [{ backend: 'opencode', maxEffort: 'high', allowFixed: true }, { backend: 'claude', maxEffort: null }],
};

function stubFetch(firstLaunch = true) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    if (url === '/api/repos') return Response.json([{ path: '/fixture/one' }, { path: '/fixture/two' }]);
    if (url === '/api/cli/setup') return Response.json({ firstLaunch });
    if (url === '/api/cli/setup/check') return Response.json(result);
    if (url === '/api/settings' && options?.method === 'PUT') {
      return Response.json({ ...defaultSettings(), ...JSON.parse(String(options.body)) });
    }
    return Response.json({ error: 'unexpected URL' }, { status: 404 });
  });
}

beforeEach(() => {
  useAppStore.setState({ settings: defaultSettings(), sessions: {}, activeSessionId: null });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Check setup', () => {
  it('shows separate names for two readiness rows of the same provider', () => {
    const claude = result.backends[1]!;
    render(<SetupCheckResult result={{
      ...result,
      backends: [
        { ...claude, accountName: 'Claude · Work', subscriptionId: 'claude-work', ready: false },
        { ...claude, accountName: 'Personal', subscriptionId: 'claude-personal' },
      ],
    }} />);

    const readiness = screen.getByRole('list', { name: 'Backend readiness' });
    const [work, personal] = within(readiness).getAllByRole('listitem');
    expect(work?.textContent).toContain('Claude · Work');
    expect(within(work!).getByText('Not ready')).toBeTruthy();
    expect(personal?.textContent).toContain('Claude · Personal');
    expect(within(personal!).getByText('Ready')).toBeTruthy();
  });

  it('checks the repository chosen in General and renders backend readiness, fixes, and repo details', async () => {
    const fetch = stubFetch();
    render(<SetupCheck />);

    fireEvent.change(await screen.findByRole('combobox', { name: 'Repository' }), { target: { value: '/fixture/two' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run check' }));

    const readiness = await screen.findByRole('list', { name: 'Backend readiness' });
    expect(within(readiness).getByText('OpenCode')).toBeTruthy();
    expect(within(readiness).getByText('Not ready')).toBeTruthy();
    expect(within(readiness).getByText('not ready: credentials missing (exit 4)')).toBeTruthy();
    expect(within(readiness).getByText('opencode auth login', { selector: 'code' })).toBeTruthy();
    expect(within(readiness).getByText('Ready')).toBeTruthy();
    expect(within(readiness).getByText('Agent tool subagents.')).toBeTruthy();
    expect(screen.getByText('python: /tools/python3 (3.13.1)')).toBeTruthy();
    expect(screen.getByText('state: /fixture/state')).toBeTruthy();
    expect(screen.getByText('volume: same as the repo (clone)')).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith('/api/cli/setup/check', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ repo: '/fixture/two' }),
    }));
  });

  it('acknowledges a completed first-run check and keeps its result visible until dismissal', async () => {
    const fetch = stubFetch();
    render(<FirstRunSetupCheck repo="/fixture/one" hasRepos reposLoading={false} team={TEAM} />);

    const card = await screen.findByRole('region', { name: 'First-run setup check' });
    expect(fetch).not.toHaveBeenCalledWith('/api/settings', expect.anything());
    fireEvent.click(within(card).getByRole('button', { name: 'Run check' }));
    expect(await within(card).findByText('opencode auth login', { selector: 'code' })).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith('/api/cli/setup/check', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ repo: '/fixture/one', team: TEAM }),
    }));
    await waitFor(() => expect(useAppStore.getState().settings?.setupCheckAcknowledged).toBe(true));
    expect(within(card).getByText('opencode auth login', { selector: 'code' })).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith('/api/settings', expect.objectContaining({
      method: 'PUT', body: JSON.stringify({ setupCheckAcknowledged: true }),
    }));
    fireEvent.click(within(card).getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'First-run setup check' })).toBeNull());
  });

  it('shows the exit code and CLI diagnostic when the check cannot run', async () => {
    const fetch = stubFetch();
    fetch.mockResolvedValueOnce(Response.json([{ path: '/fixture/one' }]));
    render(<SetupCheck />);

    const run = await screen.findByRole('button', { name: 'Run check' });
    fetch.mockResolvedValueOnce(Response.json({ code: 3, error: 'impl: repo not allowed' }, { status: 502 }));
    fireEvent.click(run);
    expect((await screen.findByRole('alert')).textContent).toBe('Setup check failed (exit 3). impl: repo not allowed');
  });

  it('keeps the first-run card unacknowledged when the check cannot run', async () => {
    const fetch = stubFetch();
    render(<FirstRunSetupCheck repo="/fixture/one" hasRepos reposLoading={false} team={TEAM} />);
    const run = await screen.findByRole('button', { name: 'Run check' });
    fetch.mockResolvedValueOnce(Response.json({ code: 3, error: 'Could not run the check.' }, { status: 502 }));
    fireEvent.click(run);
    expect((await screen.findByRole('alert')).textContent).toContain('Could not run the check.');
    expect(fetch).not.toHaveBeenCalledWith('/api/settings', expect.anything());
  });

  it('keeps no-repository guidance available until dismissal is saved in app settings', async () => {
    const fetch = stubFetch(false);
    const props = { repo: '', hasRepos: false, reposLoading: false, team: null };
    const firstView = render(<FirstRunSetupCheck {...props} />);
    expect(screen.getByText('Run a setup check after adding a repository.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Run check' })).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    firstView.unmount();

    const secondView = render(<FirstRunSetupCheck {...props} />);
    const card = screen.getByRole('region', { name: 'First-run setup check' });
    fetch.mockResolvedValueOnce(Response.json({ error: 'Settings could not be saved.' }, { status: 500 }));
    fireEvent.click(within(card).getByRole('button', { name: 'Dismiss' }));
    expect((await within(card).findByRole('alert')).textContent).toBe('Settings could not be saved.');
    fireEvent.click(within(card).getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'First-run setup check' })).toBeNull());
    expect(useAppStore.getState().settings?.setupCheckAcknowledged).toBe(true);
    secondView.unmount();

    render(<FirstRunSetupCheck {...props} />);
    expect(screen.queryByRole('region', { name: 'First-run setup check' })).toBeNull();
  });
});
