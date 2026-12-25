import { useState } from 'react';
import type { CliSetupCheck } from '../../shared/cliSetup.js';
import { isCoordinatorSubscription } from '../../shared/subscriptions.js';
import type { PreflightResult, Subscription } from '../../shared/types.js';
import { useCatalog } from '../state/catalog.js';
import { isSettingsSaveError, useAppStore } from '../state/store.js';
import { CommandHint } from './CommandHint.js';
import { DeleteSubscriptionDialog } from './DeleteSubscriptionDialog.js';
import { requestSetupCheck, SetupCheckResult } from './SetupCheck.js';
import { SubscriptionEditor } from './SubscriptionEditor.js';
import {
  BACKEND_LABELS,
  BACKEND_SWATCH,
  blankSubscription,
  configFolderSummary,
  countSessionsUsing,
  newSubscriptionId,
  withDuplicate,
  withEnabled,
  withoutSubscription,
  withSubscription,
} from './subscriptionList.js';
import { Switch } from './ToggleSwitch.js';
import { apiFetch } from '../state/serverAuth.js';

type EditorTarget = { mode: 'add' } | { mode: 'edit'; id: string };

type PreflightStatus = { kind: 'checking' } | { kind: 'ready' } | { kind: 'problem'; text: string; fix?: string };
type TestStatus = PreflightStatus | { kind: 'setup'; result: CliSetupCheck };

const ACTION_BUTTON_CLASS =
  'shrink-0 rounded-[8px] border border-line2 bg-panel2 px-2.5 py-1 text-[12px] text-muted hover:text-text disabled:cursor-not-allowed disabled:opacity-50';

async function runPreflight(id: string): Promise<PreflightStatus> {
  try {
    const response = await apiFetch(`/api/subscriptions/${encodeURIComponent(id)}/preflight`);
    const body = (await response.json()) as PreflightResult | { error?: string };
    if (!response.ok) {
      const message = 'error' in body && typeof body.error === 'string' ? body.error : 'Test failed.';
      return { kind: 'problem', text: message };
    }
    if ('ok' in body && body.ok) {
      return { kind: 'ready' };
    }
    if ('problem' in body) {
      return { kind: 'problem', text: body.problem, fix: body.fix };
    }
    return { kind: 'problem', text: 'Test failed.' };
  } catch {
    return { kind: 'problem', text: 'Could not reach the app server.' };
  }
}

function testStatusText(status: PreflightStatus): string {
  if (status.kind === 'checking') {
    return 'Checking…';
  }
  return status.kind === 'ready' ? 'Ready' : status.text;
}

function testStatusClass(status: PreflightStatus): string {
  if (status.kind === 'checking') {
    return 'text-muted';
  }
  return status.kind === 'ready' ? 'text-ok' : 'text-err';
}

interface SubscriptionRowProps {
  subscription: Subscription;
  multipleAccounts: boolean;
  busy: boolean;
  testStatus: TestStatus | undefined;
  onToggleEnabled: (enabled: boolean) => void;
  onTest: () => void;
  onEdit: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
}

function SubscriptionRow({
  subscription,
  multipleAccounts,
  busy,
  testStatus,
  onToggleEnabled,
  onTest,
  onEdit,
  onDuplicate,
  onDelete,
}: SubscriptionRowProps) {
  const { name, backend, enabled, isDefault } = subscription;
  const folder = configFolderSummary(subscription);

  return (
    <li aria-label={name} className="flex items-start gap-3 px-4 py-3">
      <span className={`mt-[7px] h-2 w-2 shrink-0 rounded-full ${BACKEND_SWATCH[backend]}`} aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex items-center gap-2">
          <div className={`flex min-w-0 flex-1 items-center gap-2 ${enabled ? '' : 'opacity-50'}`}>
            <span className="truncate text-[13.5px] font-medium text-text">{name}</span>
            {multipleAccounts && isDefault && (
              <span title="Used first for this backend" className="shrink-0 rounded-full border border-line bg-panel2 px-2 py-0.5 text-[11px] font-medium text-muted">
                Default
              </span>
            )}
          </div>
          <span className="shrink-0 text-[12px] text-muted" aria-hidden="true">
            Enabled
          </span>
          <Switch label={`${name} enabled`} checked={enabled} disabled={busy} onChange={onToggleEnabled} />
        </div>
        <div className="flex items-center gap-2">
          <div
            className={`min-w-0 flex-1 truncate text-[12px] text-muted ${enabled ? '' : 'opacity-50'}`}
            title={folder ?? undefined}
          >
            {BACKEND_LABELS[backend]}
            {folder && <span className="font-mono text-[11.5px]">{` · ${folder}`}</span>}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              aria-label={`Test ${name}`}
              disabled={testStatus?.kind === 'checking'}
              onClick={onTest}
              className={ACTION_BUTTON_CLASS}
            >
              Test
            </button>
            <button type="button" aria-label={`Edit ${name}`} onClick={onEdit} className={ACTION_BUTTON_CLASS}>
              Edit
            </button>
            <button
              type="button"
              aria-label={`Duplicate ${name}`}
              disabled={busy}
              onClick={onDuplicate}
              className={ACTION_BUTTON_CLASS}
            >
              Duplicate
            </button>
            <button
              type="button"
              aria-label={`Delete ${name}`}
              disabled={busy}
              onClick={onDelete}
              className={`${ACTION_BUTTON_CLASS} hover:border-err hover:text-err`}
            >
              Delete
            </button>
          </div>
        </div>
        {testStatus && (
          <div role="status" aria-live="polite" className="space-y-1.5">
            {testStatus.kind === 'setup'
              ? <SetupCheckResult result={testStatus.result} compact />
              : <div className={`text-[12px] ${testStatusClass(testStatus)}`}>{testStatusText(testStatus)}</div>}
            {testStatus.kind === 'problem' && testStatus.fix && (
              <CommandHint command={testStatus.fix} copyLabel={`Copy setup command for ${name}`} />
            )}
          </div>
        )}
      </div>
    </li>
  );
}

export function SubscriptionsSettings() {
  const settings = useAppStore((state) => state.settings);
  const sessions = useAppStore((state) => state.sessions);
  const activeRepo = useAppStore((state) => state.activeSessionId ? state.sessions[state.activeSessionId]?.repo : undefined);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const catalog = useCatalog();
  const [editor, setEditor] = useState<EditorTarget | null>(null);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [testStatuses, setTestStatuses] = useState<Record<string, TestStatus>>({});
  const [listError, setListError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const subscriptions = settings?.subscriptions ?? [];
  const countsByBackend = new Map<Subscription['backend'], number>();
  for (const subscription of subscriptions) {
    countsByBackend.set(subscription.backend, (countsByBackend.get(subscription.backend) ?? 0) + 1);
  }

  const saveList = async (next: Subscription[]): Promise<string | null> => {
    const result = await updateSettings({ subscriptions: next });
    return isSettingsSaveError(result) ? result.error : null;
  };

  const runListAction = async (next: Subscription[]): Promise<void> => {
    setBusy(true);
    const error = await saveList(next);
    setBusy(false);
    setListError(error);
  };

  const setTestStatus = (id: string, status: TestStatus | null): void => {
    setTestStatuses((current) => {
      const next = { ...current };
      if (status) {
        next[id] = status;
      } else {
        delete next[id];
      }
      return next;
    });
  };

  const handleTest = async (subscription: Subscription): Promise<void> => {
    const { id } = subscription;
    setTestStatus(id, { kind: 'checking' });
    if (isCoordinatorSubscription(subscription)) {
      setTestStatus(id, await runPreflight(id));
      return;
    }
    try {
      const result = await requestSetupCheck(`/api/subscriptions/${encodeURIComponent(id)}/test`, { repo: activeRepo });
      setTestStatus(id, { kind: 'setup', result });
    } catch (error) {
      setTestStatus(id, { kind: 'problem', text: error instanceof Error ? error.message : 'Setup check failed.' });
    }
  };

  const handleSave = async (draft: Subscription): Promise<string | null> => {
    const toSave = editor?.mode === 'add' ? { ...draft, id: newSubscriptionId(draft.backend, subscriptions) } : draft;
    const error = await saveList(withSubscription(subscriptions, toSave));
    if (error === null) {
      setTestStatus(toSave.id, null);
      setEditor(null);
      setListError(null);
    }
    return error;
  };

  const handleConfirmDelete = (id: string): void => {
    setPendingDeleteId(null);
    setTestStatus(id, null);
    void runListAction(withoutSubscription(subscriptions, id));
  };

  const handleDisableInstead = (id: string): void => {
    setPendingDeleteId(null);
    void runListAction(withEnabled(subscriptions, id, false));
  };

  const editing = editor?.mode === 'edit' ? subscriptions.find((s) => s.id === editor.id) : undefined;
  const pendingDelete = subscriptions.find((s) => s.id === pendingDeleteId);

  if (editor?.mode === 'add' || editing) {
    return (
      <SubscriptionEditor
        key={editing?.id ?? 'new'}
        subscription={editing ?? blankSubscription('codex')}
        isNew={!editing}
        catalog={catalog}
        onSave={handleSave}
        onCancel={() => setEditor(null)}
      />
    );
  }

  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between gap-4">
        <div>
          <div className="text-[11px] uppercase tracking-[0.06em] text-dim">Subscriptions</div>
          <div className="text-[12px] text-muted">Accounts that sessions run on.</div>
        </div>
        <button
          type="button"
          onClick={() => setEditor({ mode: 'add' })}
          className="shrink-0 rounded-[8px] border border-line2 bg-panel2 px-3 py-1.5 text-[12px] font-medium text-text hover:border-accent"
        >
          Add subscription
        </button>
      </div>

      {listError && (
        <div role="alert" className="rounded-[8px] border border-err/50 bg-err/10 px-3 py-2 text-[12.5px] text-err">
          {listError}
        </div>
      )}

      {subscriptions.length === 0 ? (
        <p className="m-0 text-[13px] text-muted">No subscriptions.</p>
      ) : (
        <ul aria-label="Subscriptions" className="m-0 list-none divide-y divide-line rounded-[12px] border border-line bg-panel p-0">
          {subscriptions.map((subscription) => (
            <SubscriptionRow
              key={subscription.id}
              subscription={subscription}
              multipleAccounts={(countsByBackend.get(subscription.backend) ?? 0) > 1}
              busy={busy}
              testStatus={testStatuses[subscription.id]}
              onToggleEnabled={(enabled) => void runListAction(withEnabled(subscriptions, subscription.id, enabled))}
              onTest={() => void handleTest(subscription)}
              onEdit={() => setEditor({ mode: 'edit', id: subscription.id })}
              onDuplicate={() => void runListAction(withDuplicate(subscriptions, subscription.id))}
              onDelete={() => setPendingDeleteId(subscription.id)}
            />
          ))}
        </ul>
      )}

      {pendingDelete && (
        <DeleteSubscriptionDialog
          name={pendingDelete.name}
          sessionCount={countSessionsUsing(Object.values(sessions), subscriptions, pendingDelete.id)}
          enabled={pendingDelete.enabled}
          onCancel={() => setPendingDeleteId(null)}
          onDelete={() => handleConfirmDelete(pendingDelete.id)}
          onDisable={() => handleDisableInstead(pendingDelete.id)}
        />
      )}
    </div>
  );
}
