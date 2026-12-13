import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StageLogEvent } from '../../shared/stageLogs.js';
import type { RoundView, StageView } from '../../shared/types.js';
import { workspaceSelection, type WorkspaceResult } from '../../shared/workspace.js';
import { StageCard } from '../../web/chat/StageCard.js';
import type { StageCallMeta } from '../../web/chat/timeline.js';
import { useAppStore } from '../../web/state/store.js';

const round: RoundView = {
  n: 1,
  backend: 'claude',
  model: 'sonnet',
  effort: { requested: 'high', applied: null, limit: null, clamped: false },
  overLimit: false,
  score: null,
  status: 'failed',
  costUsd: 4.1,
  tokens: null,
  startedAt: '2026-11-27T10:01:00Z',
  endedAt: '2026-11-27T10:01:30Z',
  fallbacks: [],
  notes: ['WARNING: The provider report omitted files.'],
  providerStatus: 'ok',
  costBasis: 'api_equivalent_not_billed',
};

const stage: StageView = {
  id: 'st-1',
  repo: '/tmp/repo',
  title: 'Wire retries',
  task: null,
  rounds: [round],
  skipped: [],
  status: 'failed',
  reason: 'child_failed',
  files: [],
};

const call: StageCallMeta = {
  toolCallId: 'call',
  command: 'impl run /tmp/task.md',
  status: 'completed',
  output: '',
  exitCode: 5,
  fallbacks: [],
  statusLine: null,
  startedAt: '2026-11-27T10:00:00Z',
  endedAt: '2026-11-27T10:03:00Z',
};

const kept: StageView = {
  ...stage, status: 'kept', reason: 'workspace_kept', exitCode: 9, workspaceKept: true,
  workspaceState: 'retained', nextAction: 'impl workspace st-1 show',
  rounds: [{ ...round, status: 'ok' }],
};

const originalRunWorkspaceAction = useAppStore.getState().runWorkspaceAction;

function showStage(view: StageView, callMeta = call) {
  useAppStore.setState({ stageSessionById: { 'st-1': 's1' }, stagesById: { 'st-1': view } });
  return render(<StageCard sessionId="s1" stageId="st-1" toolCallId="call" callMeta={callMeta} />);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useAppStore.setState({ stageSessionById: {}, stagesById: {}, runWorkspaceAction: originalRunWorkspaceAction });
});

function mockLogFetch() {
  const requests: Array<{
    url: string;
    signal: AbortSignal;
    send: (event: StageLogEvent) => void;
    close: () => void;
  }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, { signal }: { signal: AbortSignal }) => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        signal.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true });
        requests.push({
          url, signal,
          send: (event) => {
            const bytes = new TextEncoder().encode(`${JSON.stringify(event)}\n`);
            const middle = Math.floor(bytes.length / 2);
            controller.enqueue(bytes.slice(0, middle));
            controller.enqueue(bytes.slice(middle));
          },
          close: () => controller.close(),
        });
      },
    });
    return new Response(stream);
  }));
  return requests;
}

describe('StageCard', () => {
  it('names named rounds and precheck skips and identifies the exact accounts in the log picker', () => {
    mockLogFetch();
    showStage({
      ...stage,
      rounds: [
        { ...round, subscriptionId: 'work', accountName: 'Claude · Work', status: 'quota' },
        { ...round, n: 2, subscriptionId: 'old-personal', status: 'ok' },
      ],
      skipped: [{ backend: 'claude', model: 'sonnet', reason: 'quota', subscriptionId: 'work', accountName: 'Claude · Work' }],
    });
    expect(screen.getByTitle('claude@work').textContent).toBe('Claude · Work');
    expect(screen.getByTitle('claude@old-personal').textContent).toBe('Claude · old-personal');
    expect(screen.getByText('Claude · Work (sonnet, claude@work) hit its quota.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Logs' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Stage log' }));
    expect(dialog.getByRole('option', { name: 'Round 1 · Claude · Work' }).getAttribute('title')).toBe('claude@work');
    expect(dialog.getByRole('option', { name: 'Round 2 · Claude · old-personal' }).getAttribute('title')).toBe('claude@old-personal');
  });

  it('opens exact stage logs at the latest round and aborts the request when changing rounds or closing', async () => {
    const requests = mockLogFetch();
    showStage({ ...stage, rounds: [round, { ...round, n: 2, status: 'running' }], status: 'running' });
    fireEvent.click(screen.getByRole('button', { name: 'Logs' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Stage log' }));
    const picker = dialog.getByRole('combobox', { name: 'Round' }) as HTMLSelectElement;
    const output = dialog.getByRole('region', { name: 'Round log output' });
    expect(picker.value).toBe('2');
    const latest = requests[0]!;
    expect(latest.url).toBe('/api/sessions/s1/stages/st-1/logs?round=2');

    await act(async () => {
      latest.send({ type: 'start', following: true });
      latest.send({ type: 'stdout', text: 'One live line\n' });
    });
    expect(dialog.getByRole('status').textContent).toBe('Following round 2…');
    expect(output.textContent).toContain('One live line');

    fireEvent.change(picker, { target: { value: '1' } });
    expect(latest.signal.aborted).toBe(true);
    const previous = requests[1]!;
    expect(previous.url).toBe('/api/sessions/s1/stages/st-1/logs?round=1');
    const plainText = '<img src=x> was logged.';
    await act(async () => {
      previous.send({ type: 'start', following: false });
      previous.send({ type: 'stdout', text: plainText });
    });
    const current = dialog.getByRole('region', { name: 'Round log output' });
    expect(current.textContent).toBe(plainText);
    expect(current.querySelector('img')).toBeNull();
    fireEvent.click(dialog.getByRole('button', { name: 'Close' }));
    expect(previous.signal.aborted).toBe(true);
    expect(screen.queryByRole('dialog', { name: 'Stage log' })).toBeNull();
  });

  it('keeps CLI diagnostics visible, reloads after errors and cancels on unmount', async () => {
    const requests = mockLogFetch();
    const view = showStage(stage);
    fireEvent.click(screen.getByRole('button', { name: 'Logs' }));
    await act(async () => {
      requests[0]!.send({ type: 'stderr', text: 'Diagnostic from impl.' });
      requests[0]!.send({ type: 'end', error: 'impl logs exited with code 9.' });
    });
    expect(screen.getByText('Diagnostic from impl.')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe('impl logs exited with code 9.');
    fireEvent.click(screen.getByRole('button', { name: 'Reload log' }));
    await act(async () => { requests[1]!.close(); });
    expect(screen.getByRole('alert').textContent).toBe('The stage log stream ended unexpectedly.');
    fireEvent.click(screen.getByRole('button', { name: 'Reload log' }));
    const active = requests[2]!;
    view.unmount();
    expect(active.signal.aborted).toBe(true);
  });

  it('shows useful provider status, notes, local reset time and qualified round costs', () => {
    const reset = '2026-11-27T17:02:00Z';
    showStage({
      ...stage,
      rounds: [round, {
        ...round, n: 2, backend: 'opencode', model: 'minimax', costUsd: 0.25,
        costBasis: 'estimate_go_cap', costLowerBound: true, notes: [], providerStatus: 'unknown',
      }],
      skipped: [{ backend: 'agy', model: 'pro', reason: 'precheck_quota', detail: `quota: exhausted, resets ${reset}` }],
    });
    expect(screen.getByText('Provider reported success')).toBeTruthy();
    expect(screen.getByText('$4.10 (API equivalent, not billed)')).toBeTruthy();
    expect(screen.getByText('≥ $0.25')).toBeTruthy();
    expect(screen.queryByText(/unknown|precheck_quota/)).toBeNull();
    const localReset = new Date(reset).toLocaleString(undefined, {
      ...(new Date(reset).toDateString() === new Date().toDateString() ? {} : { month: 'short', day: 'numeric' }),
      hour: '2-digit', minute: '2-digit',
    });
    expect(screen.getByText(new RegExp(`resets ${localReset}`))).toBeTruthy();
    const toggle = screen.getByText('Notes (1)');
    expect(toggle.closest('details')?.open).toBe(false);
    fireEvent.click(toggle);
    expect(toggle.closest('details')?.open).toBe(true);
    expect(screen.getByText(round.notes![0]!)).toBeTruthy();
    expect(screen.getAllByText('OpenCode (minimax) exited with an error.')).toHaveLength(1);
  });

  it('shows a running record after the tool completes and a recovery command when it becomes kept', () => {
    const view = showStage({ ...stage, status: 'running', rounds: [{ ...round, status: 'running' }] });
    expect(screen.getByText('round 1 running')).toBeTruthy();
    expect(screen.queryByText('Child failed')).toBeNull();
    useAppStore.setState({
      stagesById: { 'st-1': {
        ...kept, published: false,
        nextAction: 'impl workspace st-1 recover',
      } },
    });
    view.rerender(<StageCard sessionId="s1" stageId="st-1" toolCallId="call" callMeta={call} />);
    expect(screen.getByText('impl workspace st-1 recover')).toBeTruthy();
    expect(screen.getAllByText('Claude (sonnet) has an unfinished publish that needs recovery.')).toHaveLength(1);
    expect(screen.queryByText('Applied')).toBeNull();
    expect(screen.getByRole('button', { name: 'Show changes' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Publish' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Discard' })).toBeNull();
  });

  it('inspects kept workspace paths and recorded diff without confirmation', async () => {
    const run = vi.fn().mockResolvedValue({
      stage: kept, error: null, patch: { raw: '+round evidence', incomplete: false },
      command: {
        code: 0, stderr: '',
        stdout: 'round: 1\nconflicts:\n  README.md\ncheckout: /private\nchanges:\n  src/retry.ts (new)\nnext:\n',
      },
    } satisfies WorkspaceResult);
    useAppStore.setState({ runWorkspaceAction: run });
    showStage(kept);
    expect(screen.getByText('Kept for review')).toBeTruthy();
    expect(screen.queryByText(/^Failed$/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Publish' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Discard' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Show changes' }));
    const changes = await screen.findByRole('region', { name: 'Kept workspace changes' });
    expect(within(changes).getByText('Changed paths')).toBeTruthy();
    expect(within(changes).getByText('Recorded conflicts')).toBeTruthy();
    expect(within(changes).getByText('src/retry.ts (new)', { exact: true })).toBeTruthy();
    expect(within(changes).getByText('+round evidence')).toBeTruthy();
    expect(run).toHaveBeenCalledWith('s1', 'st-1', {
      action: 'show', round: 1, guard: workspaceSelection(kept)?.guard, confirmed: false,
    });
  });

  it('confirms the exact checkout and interrupted or foreign context and leaves a refusal visible', async () => {
    const foreign: StageView = {
      ...kept, status: 'foreign', workspaceState: 'interrupted', rounds: [{ ...round, status: 'foreign' }],
    };
    const run = vi.fn().mockResolvedValue({
      stage: foreign, error: 'impl could not publish this workspace.', patch: null,
      command: { code: 9, stdout: 'Conflict in README.md', stderr: 'Try again after review' },
    } satisfies WorkspaceResult);
    useAppStore.setState({ runWorkspaceAction: run });
    showStage(foreign);

    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    const discard = screen.getByRole('dialog', { name: 'Discard kept workspace?' });
    expect(within(discard).getByText('/tmp/repo')).toBeTruthy();
    expect(within(discard).getByText('This round ran an unexpected model.')).toBeTruthy();
    expect(within(discard).getByText('This round was interrupted and may be incomplete.')).toBeTruthy();
    fireEvent.click(within(discard).getByRole('button', { name: 'Cancel' }));
    expect(run).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Publish' }));
    const publish = screen.getByRole('dialog', { name: 'Publish kept workspace?' });
    expect(within(publish).getByText(/round 1/)).toBeTruthy();
    fireEvent.click(within(publish).getByRole('button', { name: 'Publish workspace' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/exit 9/));
    expect(screen.getByText(/Conflict in README.md/).textContent).toContain('Try again after review');
    expect(run).toHaveBeenCalledWith('s1', 'st-1', {
      action: 'publish', round: 1, guard: workspaceSelection(foreign)?.guard, confirmed: true,
    });
  });

  it('uses the no-round prompt heading and names the missing implementer credentials once', () => {
    showStage({
      ...stage, title: 'Inspect retry failures', status: 'not ready', reason: 'credentials_missing', rounds: [],
      skipped: [{ backend: 'deepseek', model: 'pro', reason: 'credentials_missing' }],
    });
    expect(screen.getByText('Inspect retry failures')).toBeTruthy();
    expect(screen.getAllByText('DeepSeek (pro) was skipped because it has no API key.')).toHaveLength(1);
    expect(screen.queryByText(/Child failed|Credentials missing/)).toBeNull();
  });

  it('does not attribute an interrupted round to a provider error', () => {
    showStage({
      ...stage, status: 'interrupted', published: false, reason: 'interrupted',
      rounds: [{ ...round, status: 'interrupted', providerStatus: 'failed' }],
    });
    expect(screen.getByText('Claude (sonnet) was interrupted before the stage finished.')).toBeTruthy();
    expect(screen.queryByText('Provider reported an error')).toBeNull();
  });
});
