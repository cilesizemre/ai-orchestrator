import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ActivityFileChange } from '../../shared/types.js';
import { Files } from '../../web/panel/Files.js';

afterEach(cleanup);

it('shows applied totals, unapplied reasons, and diff controls only for applied edits', () => {
  const edit: ActivityFileChange = {
    path: 'src/current.ts', added: 2, removed: 1, status: 'modified', round: 1, actor: 'codex',
    actorLabel: 'codex', stageId: 'st-applied', applied: true, changedAt: '2026-11-29T10:00:00Z',
  };
  const files: ActivityFileChange[] = [
    edit,
    { ...edit, stageId: 'st-latest', added: 9, changedAt: '2026-11-29T10:01:00Z' },
    { ...edit, path: 'src/kept.ts', stageId: 'st-kept', applied: false, notAppliedReason: 'kept' },
    { ...edit, path: 'src/foreign.ts', stageId: 'st-foreign', applied: false, notAppliedReason: 'foreign' },
  ];
  const openDiff = vi.fn();
  render(<Files files={files} onOpenStageDiff={openDiff} />);
  fireEvent.click(screen.getByRole('button', { name: 'All files' }));
  const visible = {
    summary: Boolean(screen.queryByText('1 file changed')),
    headings: screen.queryAllByRole('heading').map((heading) => heading.textContent),
    unappliedHasDiff: screen.queryByRole('button', { name: /kept\.ts/ }) !== null,
  };
  fireEvent.change(screen.getByLabelText('Filter files'), { target: { value: 'current.ts' } });
  const applied = screen.queryByRole('region', { name: 'Applied' });
  if (applied) fireEvent.click(within(applied).getAllByRole('button', { name: /current\.ts/ })[0]!);
  expect({ ...visible, filtered: screen.queryByText('kept.ts'), openDiff: openDiff.mock.calls }).toEqual({
    summary: true,
    headings: ['Applied', 'Not applied · Work kept aside', 'Not applied · Unexpected model'],
    unappliedHasDiff: false,
    filtered: null,
    openDiff: [['st-applied', 'src/current.ts']],
  });
});
