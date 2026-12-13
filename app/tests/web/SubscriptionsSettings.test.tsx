import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Catalog } from '../../shared/catalog.js';
import type { CliSetupCheck } from '../../shared/cliSetup.js';
import {
  defaultNotificationSettings,
  type SessionMeta,
  type Settings,
  type SettingsPatch,
  type Subscription,
  type Team,
} from '../../shared/types.js';
import { SubscriptionsSettings } from '../../web/settings/SubscriptionsSettings.js';
import { resetCatalogCache } from '../../web/state/catalog.js';
import { useAppStore } from '../../web/state/store.js';

const NEW_CODEX_ID = /^codex-[0-9a-f]{8}$/;

function makeSubscription(overrides: Partial<Subscription> & Pick<Subscription, 'id' | 'name' | 'backend'>): Subscription {
  return {
    enabled: true,
    isDefault: false,
    configDir: null,
    preLaunchCommand: null,
    env: {},
    models: null,
    showQuota: true,
    ...overrides,
  };
}

function seededSubscriptions(): Subscription[] {
  return [
    makeSubscription({
      id: 'codex',
      name: 'Codex · Personal',
      backend: 'codex',
      isDefault: true,
      preLaunchCommand: "'/usr/bin/true'",
      env: { CODEX_HOME: '~/.codex-personal' },
    }),
    makeSubscription({
      id: 'codex-work',
      name: 'Codex · Work',
      backend: 'codex',
      env: { API_TOKEN: 'xyz' },
    }),
    makeSubscription({ id: 'agy', name: 'Antigravity', backend: 'agy', isDefault: true }),
    makeSubscription({ id: 'opencode', name: 'OpenCode Go', backend: 'opencode', isDefault: true }),
  ];
}

function makeSettings(subscriptions: Subscription[]): Settings {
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
    subscriptions,
    lastTeamByRepo: {},
    sessionProfiles: {},
  };
}

const CATALOG: Catalog = {
  coordinators: {
    codex: {
      models: [
        { alias: 'sol', id: 'codex-sol', efforts: ['high'] },
        { alias: 'astra', id: 'codex-astra', efforts: ['high'] },
      ],
      defaultModel: 'sol',
      defaultEffort: 'high',
      modes: [],
      defaultMode: 'auto',
    },
    claude: { defaultModel: '', defaultEffort: 'high', defaultMode: 'auto', modes: [], models: [] },
    agy: {
      models: [{ alias: 'neon', id: 'neon', efforts: ['high'] }],
      defaultModel: 'neon',
      defaultEffort: 'high',
      modes: [],
      defaultMode: 'auto',
    },
  },
  implementers: {
    codex: {
      models: [
        { alias: 'sol', id: 'codex-sol', efforts: ['high'] },
        { alias: 'implementer-only', id: 'codex-implementer-only', efforts: ['high'] },
      ],
    },
    agy: { models: [] },
    opencode: { models: [{ alias: 'kimi', id: 'kimi', efforts: [] }] },
    deepseek: { models: [] },
    claude: { models: [] },
  },
  scores: {},
};

function makeSession(id: string, team: Team['coordinator'], doneAt: string | null): SessionMeta {
  return {
    id,
    title: id,
    repo: '/repo',
    checkout: { kind: 'current', path: '/repo', branch: 'main' },
    team: { coordinator: team, implementers: [] },
    mode: 'auto',
    acpSessionId: null,
    status: 'idle',
    createdAt: '2026-11-27T10:00:00Z',
    updatedAt: '2026-11-27T10:00:00Z',
    doneAt,
  };
}

interface FetchStub {
  puts: SettingsPatch[];
  failNextPut: (status: number, message: string) => void;
  preflight: Record<string, unknown>;
  implementerTests: Record<string, CliSetupCheck>;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function requestUrl(input: RequestInfo | URL): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
}

function stubFetch(initial: Settings): FetchStub {
  let current = initial;
  let failure: { status: number; message: string } | null = null;
  const stub: FetchStub = {
    puts: [],
    failNextPut: (status, message) => {
      failure = { status, message };
    },
    preflight: {},
    implementerTests: {},
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = requestUrl(input);
    if (url === '/api/catalog') {
      return jsonResponse(CATALOG);
    }
    if (url === '/api/settings' && init?.method === 'PUT' && typeof init.body === 'string') {
      const patch = JSON.parse(init.body) as SettingsPatch;
      stub.puts.push(patch);
      if (failure) {
        const { status, message } = failure;
        failure = null;
        return jsonResponse({ error: message }, status);
      }
      current = { ...current, subscriptions: patch.subscriptions ?? current.subscriptions };
      return jsonResponse(current);
    }
    const preflightMatch = /^\/api\/subscriptions\/([^/]+)\/preflight$/.exec(url);
    if (preflightMatch) {
      const id = decodeURIComponent(preflightMatch[1] ?? '');
      return id in stub.preflight ? jsonResponse(stub.preflight[id]) : jsonResponse({ error: 'Subscription not found' }, 404);
    }
    const implementerTestMatch = /^\/api\/subscriptions\/([^/]+)\/test$/.exec(url);
    if (implementerTestMatch && init?.method === 'POST') {
      const id = decodeURIComponent(implementerTestMatch[1] ?? '');
      return id in stub.implementerTests ? jsonResponse(stub.implementerTests[id]) : jsonResponse({ error: 'Subscription not found' }, 404);
    }
    return jsonResponse(current);
  });
  return stub;
}

function lastSubscriptions(stub: FetchStub): Subscription[] {
  const last = stub.puts[stub.puts.length - 1];
  if (!last?.subscriptions) {
    throw new Error('no subscriptions PUT');
  }
  return last.subscriptions;
}

function row(name: string): HTMLElement {
  return screen.getByRole('listitem', { name });
}

function renderWith(subscriptions = seededSubscriptions()): FetchStub {
  const settings = makeSettings(subscriptions);
  const stub = stubFetch(settings);
  useAppStore.setState({ settings });
  render(<SubscriptionsSettings />);
  return stub;
}

beforeEach(() => {
  resetCatalogCache();
  useAppStore.setState({ settings: null, sessions: {}, sessionOrder: [], activeSessionId: null });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('SubscriptionsSettings list', () => {
  it('shows each subscription with its backend, default badge and actions', () => {
    renderWith();

    const personal = row('Codex · Personal');
    expect(within(personal).getByText('Default')).toBeTruthy();
    expect(within(personal).getByText('Codex', { exact: true })).toBeTruthy();
    expect(within(personal).getByRole('button', { name: 'Test Codex · Personal' })).toBeTruthy();
    expect(within(personal).getByRole('button', { name: 'Edit Codex · Personal' })).toBeTruthy();
    expect(within(personal).getByRole('button', { name: 'Duplicate Codex · Personal' })).toBeTruthy();
    expect(within(personal).getByRole('button', { name: 'Delete Codex · Personal' })).toBeTruthy();

    expect(within(row('Codex · Work')).queryByText('Default')).toBeNull();
    expect(within(row('Antigravity')).getByRole('button', { name: 'Test Antigravity' })).toBeTruthy();
    expect(within(row('OpenCode Go')).getByRole('button', { name: 'Test OpenCode Go' })).toBeTruthy();
  });

  it('hides Default when each backend has one account and still exposes all four Test actions', () => {
    const subscriptions = [
      ...seededSubscriptions().filter((subscription) => subscription.id !== 'codex-work'),
      makeSubscription({ id: 'deepseek', name: 'DeepSeek', backend: 'deepseek', isDefault: true }),
    ];
    renderWith(subscriptions);
    expect(screen.queryByText('Default')).toBeNull();
    expect(screen.getAllByRole('button', { name: /^Test / })).toHaveLength(4);
  });

  it('tests both implementer subscriptions and shows a fix for the account that needs one', async () => {
    const { implementerTests } = renderWith([
      ...seededSubscriptions(), makeSubscription({ id: 'deepseek', name: 'DeepSeek Personal', backend: 'deepseek' }),
    ]);
    implementerTests.opencode = {
      exitCode: 4, repository: [], routes: [], stderr: [],
      backends: [{ backend: 'opencode', ready: false, readiness: 'not ready: credentials missing (exit 4)', transport: 'impl rounds.',
        diagnostics: ['go credentials: missing'], fixes: ['run: opencode auth login'] }],
    };
    implementerTests.deepseek = {
      exitCode: 0, repository: [], routes: [], stderr: [],
      backends: [{ backend: 'deepseek', ready: true, readiness: 'ready', transport: 'impl rounds.', diagnostics: ['key: present'], fixes: [] }],
    };
    fireEvent.click(screen.getByRole('button', { name: 'Test OpenCode Go' }));
    fireEvent.click(screen.getByRole('button', { name: 'Test DeepSeek Personal' }));

    expect(await within(row('OpenCode Go')).findByText('opencode auth login', { selector: 'code' })).toBeTruthy();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    fireEvent.click(within(row('OpenCode Go')).getByRole('button', { name: 'Copy setup command for OpenCode' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('opencode auth login'));
    expect(await within(row('DeepSeek Personal')).findByText('Ready', { exact: true })).toBeTruthy();
    expect(within(row('DeepSeek Personal')).getByText('key: present')).toBeTruthy();
  });

  it('sends a PUT with enabled false when the Enabled toggle is turned off', async () => {
    const stub = renderWith();

    fireEvent.click(screen.getByRole('switch', { name: 'Codex · Personal enabled' }));

    await waitFor(() => expect(stub.puts).toHaveLength(1));
    const sent = lastSubscriptions(stub);
    expect(sent.find((s) => s.id === 'codex')?.enabled).toBe(false);
    expect(sent.map((s) => s.id)).toEqual(['codex', 'codex-work', 'agy', 'opencode']);
  });

  it('blocks delete of a subscription that sessions use, done ones too, and offers to disable it', async () => {
    useAppStore.setState({
      sessions: {
        a: makeSession('a', { backend: 'codex', model: 'sol', effort: 'high', mode: 'auto', subscriptionId: 'codex-work' }, null),
        b: makeSession('b', { backend: 'codex', model: 'sol', effort: 'high', mode: 'auto', subscriptionId: 'codex-work' }, null),
        c: makeSession('c', { backend: 'codex', model: 'sol', effort: 'high', mode: 'auto', subscriptionId: 'codex-work' }, '2026-11-27T11:00:00Z'),
        d: makeSession('d', { backend: 'codex', model: 'sol', effort: 'high', mode: 'auto' }, null),
      },
    });
    const stub = renderWith();

    fireEvent.click(screen.getByRole('button', { name: 'Delete Codex · Work' }));

    const dialog = screen.getByRole('dialog', { name: 'Subscription in use' });
    expect(dialog.textContent).toContain(
      '3 sessions use this subscription. Delete those sessions first, or disable the subscription.',
    );
    expect(within(dialog).queryByRole('button', { name: 'Delete' })).toBeNull();
    expect(stub.puts).toHaveLength(0);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Disable instead' }));

    await waitFor(() => expect(stub.puts).toHaveLength(1));
    const sent = lastSubscriptions(stub);
    expect(sent.map((s) => s.id)).toEqual(['codex', 'codex-work', 'agy', 'opencode']);
    expect(sent.find((s) => s.id === 'codex-work')?.enabled).toBe(false);
    expect(screen.queryByRole('dialog', { name: 'Subscription in use' })).toBeNull();
  });

  it('counts legacy sessions without an id by their resolved subscription', () => {
    useAppStore.setState({
      sessions: {
        d: makeSession('d', { backend: 'codex', model: 'sol', effort: 'high', mode: 'auto' }, '2026-11-27T11:00:00Z'),
      },
    });
    renderWith();

    fireEvent.click(screen.getByRole('button', { name: 'Delete Codex · Personal' }));

    expect(screen.getByRole('dialog', { name: 'Subscription in use' }).textContent).toContain(
      '1 session uses this subscription.',
    );
  });

  it('only asks to delete sessions first when the used subscription is already disabled', () => {
    useAppStore.setState({
      sessions: {
        a: makeSession('a', { backend: 'agy', model: 'neon', effort: 'high', mode: 'auto', subscriptionId: 'agy' }, null),
      },
    });
    renderWith(seededSubscriptions().map((s) => (s.id === 'agy' ? { ...s, enabled: false } : s)));

    fireEvent.click(screen.getByRole('button', { name: 'Delete Antigravity' }));

    const dialog = screen.getByRole('dialog', { name: 'Subscription in use' });
    expect(dialog.textContent).toContain('1 session uses this subscription. Delete those sessions first.');
    expect(within(dialog).queryByRole('button', { name: 'Disable instead' })).toBeNull();
  });

  it('asks before deleting an unused subscription, then sends a PUT without the entry', async () => {
    const stub = renderWith();

    fireEvent.click(screen.getByRole('button', { name: 'Delete Codex · Work' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete subscription?' });
    expect(dialog.textContent).toContain('No sessions use it.');
    expect(stub.puts).toHaveLength(0);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(stub.puts).toHaveLength(1));
    expect(lastSubscriptions(stub).map((s) => s.id)).toEqual(['codex', 'agy', 'opencode']);
  });

  it('keeps the list when delete is cancelled', () => {
    const stub = renderWith();

    fireEvent.click(screen.getByRole('button', { name: 'Delete Antigravity' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete subscription?' });
    expect(dialog.textContent).toContain('No sessions use it.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    expect(screen.queryByRole('dialog', { name: 'Delete subscription?' })).toBeNull();
    expect(stub.puts).toHaveLength(0);
  });

  it('duplicates a subscription as a non-default copy with a new id', async () => {
    const stub = renderWith();

    fireEvent.click(screen.getByRole('button', { name: 'Duplicate Codex · Personal' }));

    await waitFor(() => expect(stub.puts).toHaveLength(1));
    const copy = lastSubscriptions(stub).find((s) => s.name === 'Codex · Personal copy');
    expect(copy).toBeDefined();
    expect(copy?.id).toMatch(NEW_CODEX_ID);
    expect(copy?.isDefault).toBe(false);
    expect(copy?.env).toEqual({ CODEX_HOME: '~/.codex-personal' });
    expect(copy?.preLaunchCommand).toBe("'/usr/bin/true'");
    expect(await screen.findByRole('listitem', { name: 'Codex · Personal copy' })).toBeTruthy();
  });

  it('picks a free name when the copy name is taken', async () => {
    const subs = seededSubscriptions();
    subs.push(makeSubscription({ id: 'codex-copy', name: 'Codex · Personal copy', backend: 'codex' }));
    const stub = renderWith(subs);

    fireEvent.click(screen.getByRole('button', { name: 'Duplicate Codex · Personal' }));

    await waitFor(() => expect(stub.puts).toHaveLength(1));
    expect(lastSubscriptions(stub).some((s) => s.name === 'Codex · Personal copy 2')).toBe(true);
  });

  it('shows a list action error inline', async () => {
    const stub = renderWith();
    stub.failNextPut(400, 'Settings write failed');

    fireEvent.click(screen.getByRole('switch', { name: 'Antigravity enabled' }));

    expect((await screen.findByRole('alert')).textContent).toBe('Settings write failed');
  });

  it('tests a subscription and shows Checking, then Ready', async () => {
    const stub = renderWith();
    stub.preflight.codex = { ok: true };

    fireEvent.click(screen.getByRole('button', { name: 'Test Codex · Personal' }));

    expect(within(row('Codex · Personal')).getByRole('status').textContent).toBe('Checking…');
    await waitFor(() => expect(within(row('Codex · Personal')).getByRole('status').textContent).toBe('Ready'));
  });

  it('shows a failed test and copies the exact wrapped login command', async () => {
    const stub = renderWith();
    const fix = "CODEX_HOME=~/'.codex personal' codex login";
    stub.preflight.codex = { ok: false, problem: 'Codex is not logged in', fix };
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();

    fireEvent.click(screen.getByRole('button', { name: 'Test Codex · Personal' }));

    const status = within(await within(row('Codex · Personal')).findByRole('status'));
    expect(await status.findByText('Codex is not logged in')).toBeTruthy();
    expect(status.getByText(fix, { selector: 'code' }).classList.contains('whitespace-pre-wrap')).toBe(true);
    fireEvent.click(status.getByRole('button', { name: 'Copy setup command for Codex · Personal' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(fix));
  });
});

describe('SubscriptionEditor', () => {
  it('adds a Codex subscription with custom environment variables', async () => {
    const stub = renderWith(seededSubscriptions().filter((s) => s.id !== 'codex-work'));

    fireEvent.click(screen.getByRole('button', { name: 'Add subscription' }));
    const form = screen.getByRole('form', { name: 'Add subscription' });
    fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'Codex · Work' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Add variable' }));
    fireEvent.change(within(form).getByLabelText('Variable 1 name'), { target: { value: 'FOO' } });
    fireEvent.change(within(form).getByLabelText('Value of FOO'), { target: { value: 'bar' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(stub.puts).toHaveLength(1));
    const sent = lastSubscriptions(stub);
    expect(sent.slice(0, 3).map((s) => s.id)).toEqual(['codex', 'agy', 'opencode']);
    const added = sent.find((s) => s.name === 'Codex · Work');
    expect(added).toEqual({
      id: expect.stringMatching(NEW_CODEX_ID),
      name: 'Codex · Work',
      backend: 'codex',
      enabled: true,
      isDefault: false,
      configDir: null,
      preLaunchCommand: null,
      env: { FOO: 'bar' },
      models: null,
      showQuota: true,
    });
    expect(await screen.findByRole('listitem', { name: 'Codex · Work' })).toBeTruthy();
    expect(screen.queryByRole('form')).toBeNull();
  });

  it('saves the DeepSeek config folder, Keychain service and Code mode', async () => {
    const stub = renderWith(seededSubscriptions().filter((sub) => sub.backend !== 'deepseek'));
    fireEvent.click(screen.getByRole('button', { name: 'Add subscription' }));
    const form = within(screen.getByRole('form', { name: 'Add subscription' }));
    fireEvent.change(form.getByLabelText('Backend'), { target: { value: 'deepseek' } });
    fireEvent.change(form.getByLabelText('Name'), { target: { value: 'Work' } });
    fireEvent.change(form.getByLabelText('Config folder'), { target: { value: '~/.deepseek-transport' } });
    fireEvent.change(form.getByLabelText('Keychain service'), { target: { value: ' work-login ' } });
    fireEvent.change(form.getByLabelText('Code mode'), { target: { value: '0' } });
    fireEvent.click(form.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(stub.puts).toHaveLength(1));
    expect(lastSubscriptions(stub).find((sub) => sub.backend === 'deepseek')).toMatchObject({
      configDir: '~/.deepseek-transport', keychainService: 'work-login',
      env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '0' },
    });
  });

  it('masks secret env values and reveals them with Show', () => {
    renderWith();

    fireEvent.click(screen.getByRole('button', { name: 'Edit Codex · Work' }));
    const form = screen.getByRole('form', { name: 'Edit subscription' });

    const tokenValue = within(form).getByLabelText('Value of API_TOKEN') as HTMLInputElement;
    expect(tokenValue.type).toBe('password');
    expect(tokenValue.value).toBe('xyz');
    fireEvent.click(within(form).getByRole('button', { name: 'Show value of API_TOKEN' }));
    expect(tokenValue.type).toBe('text');

  });

  it('does not mask plain env values', () => {
    renderWith();

    fireEvent.click(screen.getByRole('button', { name: 'Add subscription' }));
    const form = screen.getByRole('form', { name: 'Add subscription' });
    fireEvent.click(within(form).getByRole('button', { name: 'Add variable' }));
    fireEvent.change(within(form).getByLabelText('Variable 1 name'), { target: { value: 'REGION' } });

    expect((within(form).getByLabelText('Value of REGION') as HTMLInputElement).type).toBe('text');
    expect(within(form).queryByRole('button', { name: 'Show value of REGION' })).toBeNull();
  });

  it('removes the code mode key when Code mode is set back to Default', async () => {
    const stub = renderWith([...seededSubscriptions(), makeSubscription({
      id: 'deepseek-work', name: 'DeepSeek · Work', backend: 'deepseek',
      env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1', API_TOKEN: 'xyz' },
    })]);

    fireEvent.click(screen.getByRole('button', { name: 'Edit DeepSeek · Work' }));
    const form = screen.getByRole('form', { name: 'Edit subscription' });
    fireEvent.change(within(form).getByLabelText('Code mode'), { target: { value: '' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Remove API_TOKEN' }));
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(stub.puts).toHaveLength(1));
    expect(lastSubscriptions(stub).find((s) => s.id === 'deepseek-work')?.env).toEqual({});
  });

  it('shows the server error inline and keeps the draft', async () => {
    const stub = renderWith();
    stub.failNextPut(400, 'Duplicate subscription name "Antigravity"');

    fireEvent.click(screen.getByRole('button', { name: 'Edit Codex · Work' }));
    const form = screen.getByRole('form', { name: 'Edit subscription' });
    fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'antigravity' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));

    expect((await within(form).findByRole('alert')).textContent).toBe('Duplicate subscription name "Antigravity"');
    expect((within(form).getByLabelText('Name') as HTMLInputElement).value).toBe('antigravity');
    expect(screen.getByRole('form', { name: 'Edit subscription' })).toBeTruthy();
  });

  it('hides Config folder and Code mode for agy', () => {
    renderWith();

    fireEvent.click(screen.getByRole('button', { name: 'Edit Antigravity' }));
    const form = screen.getByRole('form', { name: 'Edit subscription' });

    expect(within(form).queryByLabelText('Config folder')).toBeNull();
    expect(within(form).queryByLabelText('Code mode')).toBeNull();
    expect(within(form).queryByLabelText('Backend')).toBeNull();
  });

  it('hides Config folder when agy is picked while adding', () => {
    renderWith();

    fireEvent.click(screen.getByRole('button', { name: 'Add subscription' }));
    const form = screen.getByRole('form', { name: 'Add subscription' });
    fireEvent.change(within(form).getByLabelText('Backend'), { target: { value: 'deepseek' } });
    expect(within(form).getByLabelText('Config folder')).toBeTruthy();

    fireEvent.change(within(form).getByLabelText('Backend'), { target: { value: 'agy' } });

    expect(within(form).queryByLabelText('Config folder')).toBeNull();
    expect(within(form).queryByLabelText('Code mode')).toBeNull();
  });

  it('clears Default on the other subscriptions of the same backend', async () => {
    const stub = renderWith();

    fireEvent.click(screen.getByRole('button', { name: 'Edit Codex · Work' }));
    const form = screen.getByRole('form', { name: 'Edit subscription' });
    fireEvent.click(within(form).getByRole('switch', { name: 'Default' }));
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(stub.puts).toHaveLength(1));
    const sent = lastSubscriptions(stub);
    expect(sent.find((s) => s.id === 'codex')?.isDefault).toBe(false);
    expect(sent.find((s) => s.id === 'codex-work')?.isDefault).toBe(true);
    expect(sent.find((s) => s.id === 'agy')?.isDefault).toBe(true);
  });

  it('saves a model subset from the catalog union and blocks an empty one', async () => {
    const stub = renderWith();

    fireEvent.click(screen.getByRole('button', { name: 'Edit Codex · Work' }));
    const form = screen.getByRole('form', { name: 'Edit subscription' });
    await within(form).findByRole('checkbox', { name: 'implementer-only' });
    expect(
      within(form)
        .getAllByRole('checkbox')
        .map((box) => box.getAttribute('aria-label') ?? box.closest('label')?.textContent),
    ).toEqual(['All models', 'sol', 'astra', 'implementer-only']);

    fireEvent.click(within(form).getByRole('checkbox', { name: 'All models' }));
    fireEvent.click(within(form).getByRole('checkbox', { name: 'sol' }));
    fireEvent.click(within(form).getByRole('checkbox', { name: 'astra' }));
    fireEvent.click(within(form).getByRole('checkbox', { name: 'implementer-only' }));
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));

    expect(within(form).getByRole('alert').textContent).toBe('Pick at least one model, or All models.');
    expect(stub.puts).toHaveLength(0);

    fireEvent.click(within(form).getByRole('checkbox', { name: 'astra' }));
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(stub.puts).toHaveLength(1));
    expect(lastSubscriptions(stub).find((s) => s.id === 'codex-work')?.models).toEqual(['astra']);
  });

  it('blocks a codex model list with no model the backend can coordinate with', async () => {
    const stub = renderWith();

    fireEvent.click(screen.getByRole('button', { name: 'Edit Codex · Work' }));
    const form = screen.getByRole('form', { name: 'Edit subscription' });
    await within(form).findByRole('checkbox', { name: 'implementer-only' });
    fireEvent.click(within(form).getByRole('checkbox', { name: 'All models' }));
    fireEvent.click(within(form).getByRole('checkbox', { name: 'sol' }));
    fireEvent.click(within(form).getByRole('checkbox', { name: 'astra' }));
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));

    expect(within(form).getByRole('alert').textContent).toBe('Pick at least one model this backend can coordinate with.');
    expect(stub.puts).toHaveLength(0);

    fireEvent.click(within(form).getByRole('checkbox', { name: 'astra' }));
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(stub.puts).toHaveLength(1));
    expect(lastSubscriptions(stub).find((s) => s.id === 'codex-work')?.models).toEqual(['astra', 'implementer-only']);
  });

  it('lets an implementer-only backend keep any model subset', async () => {
    const stub = renderWith();

    fireEvent.click(screen.getByRole('button', { name: 'Edit OpenCode Go' }));
    const form = screen.getByRole('form', { name: 'Edit subscription' });
    await within(form).findByRole('checkbox', { name: 'kimi' });
    fireEvent.click(within(form).getByRole('checkbox', { name: 'All models' }));
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(stub.puts).toHaveLength(1));
    expect(lastSubscriptions(stub).find((s) => s.id === 'opencode')?.models).toEqual(['kimi']);
  });

  it('rejects two env rows with the same name', () => {
    const stub = renderWith();

    fireEvent.click(screen.getByRole('button', { name: 'Edit Codex · Work' }));
    const form = screen.getByRole('form', { name: 'Edit subscription' });
    fireEvent.click(within(form).getByRole('button', { name: 'Add variable' }));
    fireEvent.change(within(form).getByLabelText('Variable 2 name'), { target: { value: 'API_TOKEN' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));

    expect(within(form).getByRole('alert').textContent).toBe('Env key API_TOKEN is set twice.');
    expect(stub.puts).toHaveLength(0);
  });

  it('notes that history moves when the config folder of a saved subscription changes', () => {
    renderWith([...seededSubscriptions(), makeSubscription({
      id: 'deepseek', name: 'DeepSeek', backend: 'deepseek', configDir: '~/.deepseek-transport',
    })]);
    fireEvent.click(screen.getByRole('button', { name: 'Edit DeepSeek' }));
    const form = screen.getByRole('form', { name: 'Edit subscription' });
    const note = /look for their history in the new folder/;
    expect(within(form).queryByText(note)).toBeNull();

    fireEvent.change(within(form).getByLabelText('Config folder'), { target: { value: '~/.deepseek-other' } });

    expect(within(form).getByText(note)).toBeTruthy();
  });

  it('sends null for an empty DeepSeek config folder and pre-launch command', async () => {
    const stub = renderWith([...seededSubscriptions(), makeSubscription({
      id: 'deepseek', name: 'DeepSeek', backend: 'deepseek',
      configDir: '~/.deepseek-transport', preLaunchCommand: '/usr/bin/true',
    })]);
    fireEvent.click(screen.getByRole('button', { name: 'Edit DeepSeek' }));
    const form = screen.getByRole('form', { name: 'Edit subscription' });
    fireEvent.change(within(form).getByLabelText('Config folder'), { target: { value: '  ' } });
    fireEvent.change(within(form).getByLabelText('Pre-launch command'), { target: { value: '' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(stub.puts).toHaveLength(1));
    expect(lastSubscriptions(stub).find((sub) => sub.id === 'deepseek')).toMatchObject({
      configDir: null, preLaunchCommand: null,
    });
  });

  it('closes without saving on Cancel', () => {
    const stub = renderWith();

    fireEvent.click(screen.getByRole('button', { name: 'Edit Codex · Work' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(screen.queryByRole('form')).toBeNull();
    expect(stub.puts).toHaveLength(0);
  });
});
