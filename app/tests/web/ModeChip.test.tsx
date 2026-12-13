import { codexCoordinator, codexImplementer } from '../fixtures/codexCatalog.js';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Catalog } from '../../shared/catalog.js';
import type { CoordinatorBackend, CoordinatorMode, SessionMeta } from '../../shared/types.js';
import { ModeChip } from '../../web/chat/ModeChip.js';
import { resetCatalogCache } from '../../web/state/catalog.js';

const TEST_CATALOG: Catalog = {
  coordinators: {
    codex: codexCoordinator,
    claude: {
      defaultModel: 'opus',
      defaultEffort: 'high',
      defaultMode: 'auto',
      modes: [
        { mode: 'auto', acpId: 'auto', label: 'Auto', description: 'Claude handles permission decisions' },
        {
          mode: 'accept-edits',
          acpId: 'acceptEdits',
          label: 'Accept edits',
          description: 'Automatically accept all file edits',
        },
        { mode: 'default', acpId: 'default', label: 'Manual', description: 'Always ask before making changes' },
        { mode: 'plan', acpId: 'plan', label: 'Plan', description: 'Create a plan before making changes' },
      ],
      models: [{ alias: 'opus', id: 'claude-opus-5-5', efforts: ['high'] }],
    },
    agy: {
      defaultModel: 'neon',
      defaultEffort: 'high',
      defaultMode: 'auto',
      modes: [
        {
          mode: 'auto',
          acpId: 'auto',
          label: 'Auto',
          description: 'Approve edits and safe commands; ask before irreversible actions.',
        },
        {
          mode: 'accept-edits',
          acpId: 'accept-edits',
          label: 'Accept edits',
          description: 'Approve file edits in the workspace without asking.',
        },
        {
          mode: 'default',
          acpId: 'default',
          label: 'Default',
          description: 'Ask before edits and commands, per your permission settings.',
        },
        { mode: 'plan', acpId: 'plan', label: 'Plan', description: 'Plan carefully before executing a task.' },
      ],
      models: [{ alias: 'neon', id: 'gemini-4-neon', efforts: ['high'] }],
    },
  },
  implementers: {
    codex: codexImplementer,
    claude: { models: [] },
    opencode: { models: [] },
    agy: { models: [] },
    deepseek: { models: [] },
  },
  scores: {},
};

function makeSession(backend: CoordinatorBackend, mode: CoordinatorMode): SessionMeta {
  return {
    id: 'sess-1',
    title: 'Test session',
    repo: '/tmp/repo',
    checkout: { kind: 'current', path: '/tmp/repo', branch: 'main' },
    team: {
      coordinator: {
        backend,
        model: backend === 'claude' ? 'opus' : 'neon',
        effort: 'high',
        mode,
      },
      implementers: [{ backend: 'opencode', maxEffort: null }],
    },
    mode,
    acpSessionId: 'acp-1',
    status: 'idle',
    createdAt: '2026-11-26T10:00:00.000Z',
    updatedAt: '2026-11-26T10:00:00.000Z',
    doneAt: null,
  };
}

function mockCatalogFetch(catalog: Catalog = TEST_CATALOG) {
  return vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify(catalog), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  );
}

afterEach(() => {
  cleanup();
  resetCatalogCache();
  vi.restoreAllMocks();
});

describe('ModeChip', () => {
  it('shows a disabled select with the current mode key while catalog is loading', () => {
    vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise<Response>(() => {}));

    render(<ModeChip session={makeSession('claude', 'accept-edits')} disabled={false} onChange={vi.fn()} />);

    const select = screen.getByTestId('mode-chip') as HTMLSelectElement;
    expect(select.disabled).toBe(true);
    expect(select.value).toBe('accept-edits');
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual(['accept-edits']);
  });

  it('shows session.mode selected, renders backend catalog options, and calls onChange with canonical key', async () => {
    mockCatalogFetch();
    const onChange = vi.fn();

    render(<ModeChip session={makeSession('claude', 'plan')} disabled={false} onChange={onChange} />);

    const select = screen.getByLabelText('Permission mode') as HTMLSelectElement;
    await waitFor(() => {
      expect(select.disabled).toBe(false);
    });

    expect(select.value).toBe('plan');
    const options = Array.from(select.options);
    expect(options.map((o) => o.value)).toEqual(['auto', 'accept-edits', 'default', 'plan']);
    expect(options.map((o) => o.textContent)).toEqual(['Auto', 'Accept edits', 'Manual', 'Plan']);
    expect(options.map((o) => o.title)).toEqual(TEST_CATALOG.coordinators.claude.modes.map((m) => m.description));
    expect(options.some((o) => o.value === 'bypassPermissions')).toBe(false);

    fireEvent.change(select, { target: { value: 'accept-edits' } });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('accept-edits');
  });

  it('uses options for the session backend and respects the disabled prop', async () => {
    const fetchSpy = mockCatalogFetch();

    render(
      <>
        <ModeChip session={makeSession('agy', 'default')} disabled={true} onChange={vi.fn()} />
        <ModeChip session={makeSession('claude', 'auto')} disabled={false} onChange={vi.fn()} />
      </>,
    );

    const chips = screen.getAllByTestId('mode-chip') as HTMLSelectElement[];
    const agyChip = chips[0]!;
    const claudeChip = chips[1]!;

    await waitFor(() => {
      expect(claudeChip.disabled).toBe(false);
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(agyChip.disabled).toBe(true);
    expect(agyChip.value).toBe('default');
    expect(Array.from(agyChip.options).map((o) => o.textContent)).toEqual([
      'Auto',
      'Accept edits',
      'Default',
      'Plan',
    ]);
  });
});
