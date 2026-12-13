import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { StagesView } from '../../web/settings/StagesView.js';

const REPO = '/work/repo with spaces';
const STAGE = 'st-old';
const STAGE_ROW = {
  stage_id: STAGE, final_status: 'kept', reason: 'workspace_kept', updated_at: '2026-01-02T03:04:05Z',
  running: true, workspace_kept: true, workspace_state: 'kept', unfinished_publish: true,
  next_action: 'impl workspace st-old recover', size_kb: 2048,
};
const LOCK = { held: true, stale: false, owner: { pid: 123, stage: STAGE } };
const PREVIEW = { candidates: [{ stage_id: STAGE, size: '2.0M' }], total: '2.0M', bytes: 2097152, token: 'preview-token' };

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function mockCli() {
  const pruneCalls: unknown[] = [];
  let pruned = false;
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname === '/api/repos') return Response.json([{ path: REPO, name: 'repo' }]);
    if (url.searchParams.get('repo') === REPO) {
      if (url.pathname === '/api/cli/stages') return Response.json({ stages: pruned ? [] : [STAGE_ROW] });
      if (url.pathname === '/api/cli/status') {
        const selected = url.searchParams.get('stageId');
        return Response.json({ lock: LOCK, stages: selected === STAGE ? [{ ...STAGE_ROW, next_action: 'impl workspace st-old show' }] : [] });
      }
    }
    if (url.pathname === '/api/cli/prune' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      pruneCalls.push(body);
      if (body.confirmed) {
        pruned = true;
        return Response.json({ stdout: 'removed: st-old (2.0M)', stderr: '' });
      }
      return Response.json(PREVIEW);
    }
    return Response.json({ error: 'Unexpected test request' }, { status: 500 });
  });
  return { fetchSpy, pruneCalls };
}

it('renders stage metadata, flags and lock and copies the selected stage’s refreshed next action', async () => {
  const { fetchSpy } = mockCli();
  const clipboard = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  render(<StagesView initialRepo={REPO} />);
  const row = within(await screen.findByRole('row', { name: new RegExp(STAGE) }));
  expect(row.getByText('kept', { exact: true })).toBeTruthy();
  expect(row.getByText('workspace_kept')).toBeTruthy();
  expect(row.getByText('2026-01-02T03:04:05Z')).toBeTruthy();
  expect(row.getByText('2.0 MiB')).toBeTruthy();
  expect(row.getByText('Running')).toBeTruthy();
  expect(row.getByText('Kept', { exact: true })).toBeTruthy();
  expect(row.getByText('Unfinished publish')).toBeTruthy();
  expect(row.getByText('impl workspace st-old recover')).toBeTruthy();
  expect(await screen.findByText('Lock held by stage st-old')).toBeTruthy();
  fireEvent.click(row.getByRole('button', { name: `Refresh status for ${STAGE}` }));
  expect(await row.findByText('impl workspace st-old show')).toBeTruthy();
  expect(fetchSpy).toHaveBeenCalledWith(`/api/cli/status?${new URLSearchParams({ repo: REPO, stageId: STAGE })}`, expect.anything());
  fireEvent.click(row.getByRole('button', { name: `Copy next action for ${STAGE}` }));
  expect(await row.findByText('Copied.')).toBeTruthy();
  expect(clipboard).toHaveBeenCalledExactlyOnceWith('impl workspace st-old show');
});

it('previews candidates and estimated space before pruning and refreshes the repository afterwards', async () => {
  const { pruneCalls } = mockCli();
  render(<StagesView />);
  await screen.findByRole('rowheader', { name: STAGE });
  fireEvent.click(screen.getByRole('button', { name: 'Prune old stages' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Prune old stages' }));
  expect((dialog.getByLabelText('Older than (days)') as HTMLInputElement).value).toBe('30');
  expect(dialog.queryByRole('button', { name: 'Confirm prune' })).toBeNull();
  fireEvent.click(dialog.getByRole('button', { name: 'Preview prune' }));
  expect(await dialog.findByText(STAGE)).toBeTruthy();
  expect(dialog.getByText(/^Would free 2\.0M/)).toBeTruthy();
  expect(pruneCalls).toEqual([{ repo: REPO, days: 30 }]);
  fireEvent.click(dialog.getByRole('button', { name: 'Confirm prune' }));
  expect(await screen.findByText('removed: st-old (2.0M)')).toBeTruthy();
  expect(await screen.findByText('No stages for this repository.')).toBeTruthy();
  expect(pruneCalls).toEqual([{ repo: REPO, days: 30 }, { repo: REPO, days: 30, confirmed: true, token: PREVIEW.token }]);
});

it('shows a new preview and requires confirmation again when the server reports changed candidates', async () => {
  const { fetchSpy, pruneCalls } = mockCli();
  const child = fetchSpy.getMockImplementation()!;
  const replacement = { ...PREVIEW, candidates: [{ stage_id: 'st-new-candidate', size: '2.0M' }], token: 'replacement' };
  fetchSpy.mockImplementation(async (input, init) => {
    if (input === '/api/cli/prune' && JSON.parse(String(init?.body)).token === PREVIEW.token) {
      return Response.json({ error: 'The prune plan changed. Review the current preview.', preview: replacement }, { status: 409 });
    }
    return child(input, init);
  });
  render(<StagesView />);
  fireEvent.click(await screen.findByRole('button', { name: 'Prune old stages' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Prune old stages' }));
  fireEvent.click(dialog.getByRole('button', { name: 'Preview prune' }));
  fireEvent.click(await dialog.findByRole('button', { name: 'Confirm prune' }));
  expect(await dialog.findByText('st-new-candidate')).toBeTruthy();
  expect(dialog.getByRole('alert').textContent).toContain('plan changed');
  expect(screen.queryByLabelText('Prune result')).toBeNull();
  fireEvent.click(dialog.getByRole('button', { name: 'Confirm prune' }));
  await waitFor(() => expect(pruneCalls.at(-1)).toMatchObject({ confirmed: true, token: replacement.token }));
  expect(await screen.findByText('No stages for this repository.')).toBeTruthy();
});
