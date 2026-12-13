import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Activity, CostLine, QuotaView, Team } from '../../shared/types.js';
import { Cost } from '../../web/panel/Cost.js';
import { SummaryTiles } from '../../web/panel/SummaryTiles.js';
import { computeSessionTotals } from '../../web/panel/sessionTotals.js';

afterEach(cleanup);

const lines: CostLine[] = [
  { backend: 'claude', label: 'claude', costUsd: 11, basis: 'coordinator_reported', tokens: null, rounds: 0 },
  { backend: 'claude', label: 'claude', costUsd: 2, basis: 'api_equivalent_not_billed', tokens: null, rounds: 1 },
  { backend: 'opencode', label: 'opencode', costUsd: 3, basis: 'estimate_go_cap', tokens: null, rounds: 1 },
  { backend: 'codex', label: 'codex', costUsd: 0.5, basis: 'estimate_go_cap', tokens: null, rounds: 1 },
  { backend: 'deepseek', label: 'deepseek', costUsd: 4, basis: 'estimate_deepseek_peak', tokens: null, rounds: 1 },
  { backend: 'agy', label: 'agy', costUsd: null, basis: null, tokens: 'in 12, out 11', rounds: 1 },
  { backend: 'agy', label: 'agy', costUsd: null, basis: 'estimate_go_cap', lowerBound: true, tokens: null, rounds: 1 },
];

describe('session cost presentation', () => {
  it('shows one labeled amount per basis in the tile, footer, and drawer', () => {
    const activity: Activity = { cost: lines, actors: [], timeline: [], files: [], coordinatorTurns: [], warnings: [], subagents: [], stages: [], plan: null };
    render(<>
      <SummaryTiles totals={computeSessionTotals(activity, [], null)} />
      <Cost lines={lines} quota={null} expanded onToggle={vi.fn()} />
    </>);

    for (const target of ['tile-cost', 'cost-footer-toggle', 'cost-drawer']) {
      const text = screen.getByTestId(target).textContent;
      expect(text).toContain('Coordinator reported');
      expect(text).toContain('$11.00');
      expect(text).toContain('API equivalent, not billed');
      expect(text).toContain('$2.00');
      expect(text).toContain('Go cap estimate');
      expect(text).toContain('≥ $3.50');
      expect(text).toContain('DeepSeek peak estimate');
      expect(text).toContain('$4.00');
      expect(text).not.toContain('≥ $4.00');
      expect(text).not.toContain('$20.50');
    }
    expect(screen.getByTestId('cost-drawer').textContent).toContain('in 12, out 11');
    const drawer = within(screen.getByTestId('cost-drawer'));
    const coordinatorRow = drawer.getByText('Coordinator', { exact: true }).parentElement!.parentElement!;
    const coderRow = drawer.getAllByText('Coder', { exact: true })[0]!.parentElement!.parentElement!;
    expect(coordinatorRow.textContent).toContain('Claude');
    expect(coordinatorRow.textContent).toContain('$11.00');
    expect(coderRow.textContent).toContain('Claude');
    expect(coderRow.textContent).toContain('1 round');
    expect(coderRow.textContent).toContain('$2.00');
  });

  it('shows every enabled known Antigravity pool and uses the lowest quota in the footer', () => {
    const quota: QuotaView = {
      checkedAt: '2026-11-29T12:00:00Z',
      show: { agy: true, opencode: false, deepseek: false },
      agy: [
        { group: 'Gemini Models', bucket: 'Five Hour Limit Remaining', leftPct: 64, disabled: false, reset: null },
        { group: 'Gemini Models', bucket: 'Weekly Limit Remaining', leftPct: 88, disabled: false, reset: null },
        { group: 'Claude/GPT Models', bucket: 'Five Hour Limit Remaining', leftPct: 3, disabled: false, reset: null },
        { group: 'Disabled Models', bucket: 'Weekly Limit Remaining', leftPct: 0, disabled: true, reset: null },
        { group: 'Unknown Models', bucket: 'Weekly Limit Remaining', leftPct: null, disabled: false, reset: null },
      ],
      agyError: null, claude: [], opencodeMonthUsd: null, opencodeLimitHitAt: null,
    };
    const team: Team = {
      coordinator: { backend: 'agy', model: 'carbon', effort: 'high', mode: 'auto' },
      implementers: [],
    };
    render(<Cost lines={lines.filter(({ backend }) => backend === 'agy')} quota={quota} team={team} expanded onToggle={vi.fn()} />);

    expect(screen.getByTestId('cost-footer-toggle').textContent).toContain('Agy 3% left');
    const drawer = within(screen.getByTestId('cost-drawer'));
    const labels = drawer.getAllByText(/quota left$/).map((span) => span.parentElement?.textContent);
    expect(labels).toEqual([
      'Claude/GPT Models · Five Hour3% quota left',
      'Gemini Models · Five Hour64% quota left',
      'Gemini Models · Weekly88% quota left',
    ]);
    expect(drawer.queryByText(/Disabled Models|Unknown Models/)).toBeNull();
  });

  it('shows Go allowance windows alongside OpenCode rounds and omits historical limit events', () => {
    const quota: QuotaView = {
      checkedAt: '2026-12-01T12:00:00Z',
      show: { agy: false, opencode: true, deepseek: false },
      agy: [],
      agyError: null,
      claude: [],
      opencode: [{
        subscriptionId: 'opencode',
        name: 'OpenCode Go',
        rows: [
          { key: 'rolling', label: '5h', leftPct: 100, reset: null },
          { key: 'weekly', label: 'weekly', leftPct: 100, reset: null },
          { key: 'monthly', label: 'monthly', leftPct: 50, reset: null },
        ],
        error: null,
      }],
      opencodeMonthUsd: 123.45,
      opencodeLimitHitAt: '2026-11-28T12:00:00Z',
    };
    const openCodeLines = lines.filter(({ backend }) => backend === 'opencode');
    const { rerender } = render(<Cost lines={openCodeLines} quota={quota} expanded onToggle={vi.fn()} />);

    const footer = screen.getByTestId('cost-footer-toggle');
    const drawer = within(screen.getByTestId('cost-drawer'));
    expect(footer.textContent).toContain('OpenCode Go · monthly · 50% left');
    expect(drawer.getByText('OpenCode Go', { exact: true })).toBeTruthy();
    expect(drawer.getAllByText(/quota left$/).map((span) => span.parentElement?.textContent)).toEqual([
      '5h100% quota left',
      'weekly100% quota left',
      'monthly50% quota left',
    ]);
    expect(drawer.queryByText(/\$123\.45|limit hit/i)).toBeNull();

    const multipleAccounts: QuotaView = {
      ...quota,
      opencode: [...quota.opencode!, {
        subscriptionId: 'work',
        name: 'Work',
        rows: [{ key: 'weekly', label: 'weekly', leftPct: 8, reset: null }],
        error: null,
      }],
    };
    rerender(<Cost lines={openCodeLines} quota={multipleAccounts} expanded onToggle={vi.fn()} />);
    expect(footer.textContent).toContain('OpenCode · Work · weekly · 8% left');
    expect(drawer.getByText('Work', { exact: true })).toBeTruthy();

    rerender(<Cost lines={openCodeLines} quota={{ ...quota, opencode: undefined }} expanded onToggle={vi.fn()} />);
    expect(footer.textContent).toContain('Session cost & quota');
    expect(drawer.getByText('OpenCode Go limits unavailable')).toBeTruthy();
    expect(drawer.queryByText(/\$123\.45|limit hit/i)).toBeNull();

    rerender(<Cost lines={openCodeLines} quota={{ ...quota, show: { ...quota.show, opencode: false } }} expanded onToggle={vi.fn()} />);
    expect(footer.textContent).toContain('Session cost & quota');
    expect(drawer.queryByText(/quota left$|limits unavailable/)).toBeNull();
  });
});
