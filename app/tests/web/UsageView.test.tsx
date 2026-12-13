import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { UsageView } from '../../web/settings/UsageView.js';
import { cliUsageFixture, usageRepo, usageSince } from '../fixtures/cliUsage.js';

const allQuery = `/api/cli/usage?since=${usageSince}`;

beforeEach(() => {
  vi.setSystemTime(new Date(2026, 2, 4, 23, 30));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('shows independent cost bases and lower bounds, with rounds and tokens per model', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
    Response.json(input === '/api/repos' ? [usageRepo] : cliUsageFixture),
  );
  render(<UsageView />);

  const totals = within(await screen.findByRole('region', { name: 'Cost totals' }));
  expect(totals.getAllByRole('term').map((term) => term.textContent)).toEqual([
    'API equivalent, not billed',
    'DeepSeek peak estimate',
    'Go plan estimate',
  ]);
  expect(totals.getAllByRole('definition').map((cell) => cell.textContent)).toEqual([
    '$1.50',
    '$0.40',
    '$0.30 (lower bound)',
  ]);
  expect(screen.queryByText('$2.20')).toBeNull();

  const openCode = screen.getByRole('heading', { name: 'OpenCode' }).closest('article')!;
  expect(within(openCode).getByText('360')).toBeTruthy();
  expect(within(openCode).getByText('$0.30 (lower bound)')).toBeTruthy();
  const models = within(openCode).getAllByRole('listitem');
  expect(models.map((model) => model.textContent)).toEqual([
    'opencode-go/glm3 roundsInput350Output70',
    'opencode-go/x1 roundInput10Output2',
  ]);
  const agy = screen.getByRole('heading', { name: 'Agy' }).closest('article')!;
  expect(within(agy).getByText('Subscription quota')).toBeTruthy();
});

it('labels token counts as incomplete when the CLI reports an uncertain period baseline', async () => {
  const report = {
    ...cliUsageFixture,
    backends: cliUsageFixture.backends.map((backend) => backend.backend === 'opencode'
      ? { ...backend, tokens_complete: false }
      : backend),
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
    Response.json(input === '/api/repos' ? [usageRepo] : report),
  );
  render(<UsageView />);

  const openCode = (await screen.findByRole('heading', { name: 'OpenCode' })).closest('article')!;
  expect(within(openCode).getByText('360')).toBeTruthy();
  expect(within(openCode).getByText('Some token counts could not be determined for this period.')).toBeTruthy();
});

it('uses the local week-ago date, filters by repository and date, and ignores older responses', async () => {
  let finishInitial!: (response: Response) => void;
  const initial = new Promise<Response>((resolve) => { finishInitial = resolve; });
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    if (input === '/api/repos') return Response.json([usageRepo]);
    if (input === allQuery) return initial;
    return Response.json({ ...cliUsageFixture, backends: [], totals: [] });
  });
  render(<UsageView />);

  const since = screen.getByLabelText<HTMLInputElement>('Since');
  expect(since.value).toBe(usageSince);
  expect(screen.getByRole('status').textContent).toBe('Loading usage…');
  expect(fetchMock).toHaveBeenCalledWith(allQuery, expect.anything());

  await screen.findByRole('option', { name: usageRepo.name });
  fireEvent.change(screen.getByRole('combobox', { name: 'Repository' }), { target: { value: usageRepo.path } });
  const repoQuery = new URLSearchParams({ since: usageSince, repo: usageRepo.path });
  expect(fetchMock).toHaveBeenCalledWith(`/api/cli/usage?${repoQuery}`, expect.anything());

  fireEvent.change(since, { target: { value: '2026-03-01' } });
  repoQuery.set('since', '2026-03-01');
  expect(fetchMock).toHaveBeenCalledWith(`/api/cli/usage?${repoQuery}`, expect.anything());
  await screen.findByText('No usage for this date and repository selection.');

  await act(async () => finishInitial(Response.json(cliUsageFixture)));
  expect(screen.getByText('No usage for this date and repository selection.')).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Cost totals' })).toBeNull();

  fireEvent.change(since, { target: { value: '' } });
  expect(screen.getByText('Choose a start date.')).toBeTruthy();
  expect(fetchMock).toHaveBeenCalledTimes(4);
});

it('shows the CLI error and reloads the same filter on retry', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(Response.json({ error: 'impl: jq is missing', code: 2 }, { status: 502 }))
    .mockResolvedValueOnce(Response.json({ ...cliUsageFixture, backends: [], totals: [] }));
  render(<UsageView />);

  expect((await screen.findByRole('alert')).textContent).toBe('impl: jq is missing (exit 2)');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await screen.findByText('No usage for this date and repository selection.');
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/api/repos', allQuery, allQuery]);
});
