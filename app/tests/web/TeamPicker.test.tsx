import { codexCoordinator, codexImplementer } from '../fixtures/codexCatalog.js';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cliCommand, type Catalog } from '../../shared/catalog.js';
import type { Subscription, Team } from '../../shared/types.js';
import { TeamPicker } from '../../web/newSession/TeamPicker.js';

const TEST_CATALOG: Catalog = {
  coordinators: {
    claude: {
      defaultModel: 'opus',
      defaultEffort: 'high',
      defaultMode: 'auto',
      modes: [{ mode: 'auto', acpId: 'auto', label: 'Auto', description: '' }],
      models: [{ alias: 'opus', id: 'claude-opus-fixture', efforts: ['high'] }],
    },
    codex: codexCoordinator,
    agy: {
      defaultModel: 'neon',
      defaultEffort: 'high',
      defaultMode: 'auto',
      modes: [
        { mode: 'auto', acpId: 'auto', label: 'Auto', description: 'Approve edits and safe commands; ask before irreversible actions.' },
        { mode: 'accept-edits', acpId: 'accept-edits', label: 'Accept edits', description: 'Approve file edits in the workspace without asking.' },
        { mode: 'default', acpId: 'default', label: 'Default', description: 'Ask before edits and commands, per your permission settings.' },
        { mode: 'plan', acpId: 'plan', label: 'Plan', description: 'Plan carefully before executing a task.' },
      ],
      models: [
        { alias: 'neon', id: 'gemini-4-neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
        { alias: 'carbon', id: 'gemini-4-carbon', efforts: ['low', 'medium', 'high'] },
      ],
    },
  },
  implementers: {
    claude: { models: [] },
    codex: codexImplementer,
    opencode: {
      models: [
        { alias: 'light', id: 'minimax-m3', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
        { alias: 'mid', id: 'glm-5.3', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
        { alias: 'strong', id: 'qwen3.8-max', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
        { alias: 'max', id: 'kimi-k3', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      ],
    },
    agy: {
      models: [
        { alias: 'neon', id: 'gemini-4-neon', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
        { alias: 'carbon', id: 'gemini-4-carbon', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
        { alias: 'flash', id: 'gemini-3.8-flash', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      ],
    },
    deepseek: {
      models: [
        { alias: 'pro', id: 'deepseek-v4-pro[1m]', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
        { alias: 'flash', id: 'deepseek-flash[1m]', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      ],
    },
  },
  scores: {
    'gpt-6.2-sol': 59,
    'gpt-6.2-sol-high': 52,
    'gpt-6.2-sol-medium': 48,
    'gpt-6.2-astra-high': 62,
    'gpt-6.2-astra-medium': 56,
    'gemini-4-neon-high': 60,
    'gemini-4-neon-medium': 55,
    'gemini-4-carbon-high': 60,
    'glm-5.3': 32,
    'glm-5.3-low': 23,
    'minimax-m3': 19,
    'qwen3.8-max': 34,
    'kimi-k3-low': 17,
  },
};

function subscription(overrides: Partial<Subscription> & Pick<Subscription, 'id' | 'name'>): Subscription {
  return {
    backend: 'codex',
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

const SUBSCRIPTIONS: Subscription[] = [
  subscription({ id: 'codex', name: 'Codex · Personal', isDefault: true }),
  subscription({ id: 'codex-work', name: 'Codex · Work', models: ['sol'] }),
  subscription({ id: 'codex-old', name: 'Codex · Old', enabled: false }),
  subscription({ id: 'agy', name: 'Antigravity', backend: 'agy', isDefault: true }),
  subscription({ id: 'opencode', name: 'OpenCode Go', backend: 'opencode', isDefault: true }),
  subscription({ id: 'deepseek', name: 'DeepSeek', backend: 'deepseek', isDefault: true }),
];

function baseTeam(): Team {
  return {
    coordinator: { backend: 'codex', model: 'sol', effort: 'high', mode: 'auto', subscriptionId: 'codex' },
    implementers: [
      { backend: 'opencode', maxEffort: null },
      { backend: 'agy', maxEffort: null },
      { backend: 'codex', maxEffort: null },
    ],
  };
}

function Harness({
  initialTeam,
  initialFolded = false,
  subscriptions = SUBSCRIPTIONS,
}: {
  initialTeam?: Team;
  initialFolded?: boolean;
  subscriptions?: Subscription[];
}) {
  const [team, setTeam] = useState<Team>(() => initialTeam ?? baseTeam());
  const [folded, setFolded] = useState(initialFolded);
  return (
    <TeamPicker
      catalog={TEST_CATALOG}
      subscriptions={subscriptions}
      team={team}
      onChange={setTeam}
      folded={folded}
      onToggleFold={() => setFolded((prev) => !prev)}
      preview={{ command: cliCommand(team, undefined, '/fixture/store'), routes: [], warnings: [] }}
    />
  );
}

afterEach(() => {
  cleanup();
});

describe('TeamPicker', () => {
  it('excludes legacy Claude accounts from both team pickers', () => {
    const legacy = subscription({ id: 'claude-fixture', name: 'Claude fixture', backend: 'claude', isDefault: true });
    render(<Harness subscriptions={[...SUBSCRIPTIONS, legacy]} />);
    const coordinatorChoices = within(screen.getByLabelText('Coordinator subscription'));
    expect(coordinatorChoices.queryByRole('option', { name: legacy.name })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Add implementer/i }));
    expect(screen.queryByRole('button', { name: /Add Claude/i })).toBeNull();
  });

  it('keeps the unqualified legacy command without a settings assignment', () => {
    const team: Team = { ...baseTeam(), coordinator: { backend: 'codex', model: 'sol', effort: 'high', mode: 'auto' } };
    render(<TeamPicker catalog={TEST_CATALOG} subscriptions={SUBSCRIPTIONS} team={team} onChange={vi.fn()} />);
    expect(screen.getByTestId('cli-command').textContent).toBe(cliCommand(team));
    expect(screen.getByTestId('cli-command').textContent).not.toContain('AI_ORCHESTRATOR_DATA_DIR');
  });

  it('selects Codex as coordinator and implementer and exposes its supported modes', () => {
    const initialTeam: Team = {
      coordinator: { backend: 'agy', subscriptionId: 'agy', model: 'neon', effort: 'high', mode: 'plan' },
      implementers: baseTeam().implementers.filter((entry) => entry.backend !== 'codex'),
    };
    render(<Harness initialTeam={initialTeam} />);
    fireEvent.change(screen.getByLabelText('Coordinator subscription'), { target: { value: 'codex-work' } });
    expect((screen.getByLabelText('Coordinator model') as HTMLSelectElement).value).toBe('sol');
    const modes = screen.getByLabelText('Coordinator mode') as HTMLSelectElement;
    expect(Array.from(modes.options).map(option => option.value)).toEqual(['auto', 'accept-edits', 'default']);
    expect(modes.value).toBe('auto');
    expect((screen.getByLabelText('Coordinator effort') as HTMLSelectElement).value).toBe('high');
    const efforts = screen.getByLabelText('Coordinator effort') as HTMLSelectElement;
    expect(Array.from(efforts.options).map(option => option.value)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    fireEvent.change(efforts, { target: { value: 'xhigh' } });
    expect(screen.getByTestId('cli-command').textContent).toContain('--coordinator-effort xhigh');
    fireEvent.change(efforts, { target: { value: 'high' } });
    fireEvent.click(screen.getByRole('button', { name: /Add implementer/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Add codex' }));
    fireEvent.change(screen.getByLabelText('codex max effort'), { target: { value: 'high' } });
    expect(screen.getByTestId('model-chip-codex-sol')).toBeTruthy();
    expect(screen.getByTestId('cli-command').textContent).toContain('ai --coordinator codex --coordinator-subscription codex-work --implementor opencode,agy,codex:high --coordinator-model sol --coordinator-effort high --coordinator-mode auto');
  });

  it('reorders, removes, and adds implementers and keeps the CLI line in sync', () => {
    render(<Harness />);

    const cli = () => screen.getByTestId('cli-command').textContent ?? '';
    expect(cli()).toContain(cliCommand(baseTeam()));

    fireEvent.click(screen.getByRole('button', { name: 'Move agy up' }));
    expect(cli()).toContain('--implementor agy,opencode,codex');

    fireEvent.click(screen.getByRole('button', { name: 'Move agy down' }));
    expect(cli()).toContain('--implementor opencode,agy,codex');

    fireEvent.click(screen.getByRole('button', { name: 'Remove agy' }));
    expect(screen.queryByTestId('implementer-row-agy')).toBeNull();
    expect(cli()).toContain('--implementor opencode,codex');

    fireEvent.click(screen.getByRole('button', { name: /Add implementer/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Add deepseek' }));
    expect(screen.getByTestId('implementer-row-deepseek')).toBeTruthy();
    expect(cli()).toContain('--implementor opencode,codex,deepseek');
  });

  it('adds +fixed for a capped implementer and clears it when the cap is removed', () => {
    render(<Harness />);
    const row = within(screen.getByTestId('implementer-row-opencode'));
    const cap = row.getByLabelText('opencode max effort');
    const checkbox = () => row.queryByRole('checkbox', { name: 'Allow fixed-effort models' }) as HTMLInputElement | null;
    const command = () => screen.getByTestId('cli-command').textContent ?? '';
    expect(checkbox()).toBeNull();
    fireEvent.change(cap, { target: { value: 'high' } });
    fireEvent.click(checkbox()!);
    expect(command()).toContain('--implementor opencode:high+fixed,agy,codex');
    fireEvent.change(cap, { target: { value: '' } });
    expect(checkbox()).toBeNull();
    fireEvent.change(cap, { target: { value: 'medium' } });
    expect(checkbox()?.checked).toBe(false);
    expect(command()).toContain('--implementor opencode:medium,agy,codex');
  });

  it('updates model score chips and CLI line when max effort or coordinator changes', () => {
    render(<Harness />);

    expect(screen.getByTestId('coordinator-score').textContent).toContain('52');
    expect(screen.getByTestId('model-chip-agy-neon').textContent).toContain('60');
    expect(screen.getByTestId('model-chip-agy-flash').textContent).toContain('—');
    expect(screen.getByTestId('model-chip-codex-sol').textContent).toContain('59');

    fireEvent.change(screen.getByLabelText('agy max effort'), { target: { value: 'high' } });
    expect(screen.getByTestId('model-chip-agy-neon').textContent).toContain('60');
    expect(screen.getByTestId('model-chip-agy-flash').textContent).toContain('—');

    fireEvent.change(screen.getByLabelText('codex max effort'), { target: { value: 'medium' } });
    expect(screen.getByTestId('model-chip-codex-sol').textContent).toContain('48');
    expect(screen.getByTestId('model-chip-codex-astra').textContent).toContain('56');

    fireEvent.change(screen.getByLabelText('Coordinator model'), { target: { value: 'astra' } });
    expect(screen.getByTestId('coordinator-score').textContent).toContain('62');

    expect(screen.getByTestId('cli-command').textContent).toContain(
      'ai --coordinator codex --coordinator-subscription codex --implementor opencode,agy:high,codex:medium --coordinator-model astra --coordinator-effort high',
    );
  });

  it('folds to a single summary line and expands on click', () => {
    render(<Harness initialFolded />);

    const foldedBar = screen.getByTestId('team-picker-folded');
    expect(within(foldedBar).getByText('Codex · Personal · sol · high · Auto review')).toBeTruthy();
    expect(screen.queryByLabelText('Coordinator subscription')).toBeNull();

    fireEvent.click(within(foldedBar).getByRole('button', { name: /Edit team/i }));
    expect(screen.getByLabelText('Coordinator subscription')).toBeTruthy();
  });

  it('defaults coordinator mode to auto, lists catalog modes only, updates onChange and CLI, and keeps mode on backend switch', () => {
    const onChange = vi.fn();
    render(<TeamPicker catalog={TEST_CATALOG} subscriptions={SUBSCRIPTIONS} team={baseTeam()} onChange={onChange} />);

    const modeSelect = screen.getByLabelText('Coordinator mode') as HTMLSelectElement;
    expect(modeSelect.value).toBe('auto');

    const options = Array.from(modeSelect.options);
    expect(options.map((o) => o.value)).toEqual(['auto', 'accept-edits', 'default']);
    expect(options.map((o) => o.textContent)).toEqual(['Auto review', 'Workspace access', 'Read-only']);
    expect(options.map((o) => o.title)).toEqual(TEST_CATALOG.coordinators.codex.modes.map((m) => m.description));
    expect(options.some((o) => o.value === 'bypassPermissions')).toBe(false);

    fireEvent.change(modeSelect, { target: { value: 'accept-edits' } });
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        coordinator: expect.objectContaining({ mode: 'accept-edits' }),
      }),
    );

    cleanup();
    render(<Harness />);
    const harnessMode = screen.getByLabelText('Coordinator mode') as HTMLSelectElement;
    fireEvent.change(harnessMode, { target: { value: 'accept-edits' } });
    expect(harnessMode.value).toBe('accept-edits');
    expect(screen.getByTestId('cli-command').textContent).toContain('--coordinator-mode accept-edits');

    fireEvent.change(screen.getByLabelText('Coordinator subscription'), { target: { value: 'agy' } });
    const agyMode = screen.getByLabelText('Coordinator mode') as HTMLSelectElement;
    expect(agyMode.value).toBe('accept-edits');
    expect(Array.from(agyMode.options).map((o) => o.textContent)).toEqual([
      'Auto',
      'Accept edits',
      'Default',
      'Plan',
    ]);
    expect(screen.getByTestId('cli-command').textContent).toContain('--coordinator-mode accept-edits');
  });

  it('falls back to backend defaultMode when switching to a backend without the current mode', () => {
    const limitedCatalog: Catalog = {
      ...TEST_CATALOG,
      coordinators: {
        ...TEST_CATALOG.coordinators,
        agy: {
          ...TEST_CATALOG.coordinators.agy,
          defaultMode: 'default',
          modes: TEST_CATALOG.coordinators.agy.modes.filter((m) => m.mode !== 'accept-edits'),
        },
      },
    };
    const onChange = vi.fn();
    const planTeam: Team = {
      ...baseTeam(),
      coordinator: { ...baseTeam().coordinator, mode: 'accept-edits' },
    };

    render(
      <TeamPicker catalog={limitedCatalog} subscriptions={SUBSCRIPTIONS} team={planTeam} onChange={onChange} />,
    );
    fireEvent.change(screen.getByLabelText('Coordinator subscription'), { target: { value: 'agy' } });

    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        coordinator: expect.objectContaining({ backend: 'agy', mode: 'default', subscriptionId: 'agy' }),
      }),
    );
  });

  it('lists enabled coordinator subscriptions by name', () => {
    render(<Harness />);

    const select = screen.getByLabelText('Coordinator subscription') as HTMLSelectElement;
    const options = Array.from(select.options);
    expect(options.map((o) => o.textContent)).toEqual(['Codex · Personal', 'Codex · Work', 'Antigravity']);
    expect(options.map((o) => o.value)).toEqual(['codex', 'codex-work', 'agy']);
    expect(select.value).toBe('codex');
  });

  it('leaves out subscriptions without a model the backend can coordinate with', () => {
    const withDeadEnd = [...SUBSCRIPTIONS, subscription({ id: 'codex-sonnet', name: 'Codex · Sonnet', models: ['sonnet'] })];
    render(<Harness subscriptions={withDeadEnd} />);

    const select = screen.getByLabelText('Coordinator subscription') as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.value)).toEqual(['codex', 'codex-work', 'agy']);
  });

  it('switches to a subscription, limits models to it and reports its id', () => {
    const onChange = vi.fn();
    const astraTeam: Team = {
      ...baseTeam(),
      coordinator: { ...baseTeam().coordinator, model: 'astra', effort: 'max', mode: 'accept-edits' },
    };
    render(<TeamPicker catalog={TEST_CATALOG} subscriptions={SUBSCRIPTIONS} team={astraTeam} onChange={onChange} />);

    fireEvent.change(screen.getByLabelText('Coordinator subscription'), { target: { value: 'codex-work' } });

    expect(onChange).toHaveBeenCalledWith({
      ...astraTeam,
      coordinator: { backend: 'codex', model: 'sol', effort: 'high', mode: 'accept-edits', subscriptionId: 'codex-work' },
    });
  });

  it('shows only the models the subscription allows', () => {
    render(<Harness />);

    fireEvent.change(screen.getByLabelText('Coordinator subscription'), { target: { value: 'codex-work' } });

    const models = screen.getByLabelText('Coordinator model') as HTMLSelectElement;
    expect(Array.from(models.options).map((o) => o.value)).toEqual(['sol']);
  });

  it('offers only implementer backends with an enabled subscription', () => {
    const withoutDeepseek = SUBSCRIPTIONS.map((s) => (s.backend === 'deepseek' ? { ...s, enabled: false } : s));
    render(<Harness subscriptions={withoutDeepseek} />);

    expect(screen.queryByRole('button', { name: /Add implementer/i })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Remove agy' }));
    fireEvent.click(screen.getByRole('button', { name: /Add implementer/i }));
    expect(screen.getByRole('button', { name: 'Add agy' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add deepseek' })).toBeNull();
  });

  it('includes the selected coordinator account in the CLI command', () => {
    render(<Harness />);
    fireEvent.change(screen.getByLabelText('Coordinator subscription'), { target: { value: 'codex-work' } });
    expect(screen.getByTestId('cli-command').textContent).toContain('--coordinator-subscription codex-work');

    fireEvent.click(screen.getByRole('button', { name: /Fold/i }));
    expect(within(screen.getByTestId('team-picker-folded')).getByText('Codex · Work · sol · high · Auto review')).toBeTruthy();
    expect(screen.getByTestId('cli-command').textContent).toContain('--coordinator-subscription codex-work');
  });

  it('changes a bare route to a named account and reorders independent accounts from the same backend', () => {
    const subs = SUBSCRIPTIONS.map((sub) => sub.id === 'codex-work'
      ? { ...sub, models: ['gpt-6.2-sol'] }
      : sub);
    render(<Harness initialTeam={{ ...baseTeam(), implementers: [{ backend: 'codex', maxEffort: 'medium' }] }} subscriptions={subs} />);
    fireEvent.change(screen.getByLabelText('codex account'), { target: { value: 'codex-work' } });
    const work = within(screen.getByTestId('implementer-row-codex@codex-work'));
    expect(work.getByTestId('model-chip-codex@codex-work-sol')).toBeTruthy();
    expect(work.queryByTestId('model-chip-codex@codex-work-astra')).toBeNull();
    expect((work.getByLabelText('Codex · Work max effort') as HTMLSelectElement).value).toBe('medium');
    fireEvent.click(work.getByLabelText('Allow fixed-effort models'));

    fireEvent.click(screen.getByRole('button', { name: /Add implementer/i }));
    expect(screen.queryByRole('button', { name: /^Add codex$/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add Codex · Old' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add Codex · Personal' }));
    expect(screen.getByTestId('model-chip-codex@codex-astra')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Move Codex · Personal up' }));
    expect(screen.getByTestId('cli-command').textContent).toContain('--implementor codex@codex,codex@codex-work:medium+fixed');
    fireEvent.click(screen.getByRole('button', { name: /Fold/i }));
    const summary = within(screen.getByTestId('team-picker-folded'));
    expect(summary.getByText('Codex · Personal')).toBeTruthy();
    expect(summary.getByText('Codex · Work')).toBeTruthy();
  });

  it('offers an account with uncatalogued models and excludes unsupported custom Antigravity logins', () => {
    const extra = [
      subscription({ id: 'codex-private', name: 'Private', models: ['custom-provider-model'] }),
      subscription({ id: 'agy-extra', name: 'Another login', backend: 'agy' }),
    ];
    render(<Harness subscriptions={[...SUBSCRIPTIONS, ...extra]} initialTeam={{ ...baseTeam(), implementers: [] }} />);
    fireEvent.click(screen.getByRole('button', { name: /Add implementer/i }));
    expect(screen.queryByRole('button', { name: /Another login/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add Codex · Private' }));
    expect(within(screen.getByTestId('implementer-row-codex@codex-private')).getByText('No matching models in the catalog')).toBeTruthy();
    expect(screen.getByTestId('cli-command').textContent).toContain('--implementor codex@codex-private');
  });
});
