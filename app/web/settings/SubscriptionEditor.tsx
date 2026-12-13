import { useId, useState, type FormEvent, type ReactNode } from 'react';
import type { Catalog } from '../../shared/catalog.js';
import { CODE_MODE_ENV } from '../../shared/subscriptions.js';
import { isActiveCoordinator } from '../../shared/types.js';
import type { Backend, CoordinatorBackend, Subscription } from '../../shared/types.js';
import { EnvEditor, envRowsFrom, type EnvRow } from './EnvEditor.js';
import { BACKEND_LABELS, ACTIVE_BACKENDS } from './subscriptionList.js';
import { ToggleSwitch } from './ToggleSwitch.js';

type CodeMode = '' | '1' | '0';

const CODE_MODE_OPTIONS: ReadonlyArray<{ value: CodeMode; label: string }> = [
  { value: '', label: 'Default' },
  { value: '1', label: 'On (1)' },
  { value: '0', label: 'Off (0)' },
];

const FIELD_LIMITS = {
  name: 60,
  configDir: 1024,
  keychainService: 255,
  preLaunchCommand: 2000,
};

const INPUT_CLASS =
  'w-full rounded-[8px] border border-line2 bg-panel2 px-2.5 py-1.5 text-[13px] text-text placeholder:text-dim focus:border-accent focus:outline-none';
const SELECT_CLASS =
  'cursor-pointer rounded-[9px] border border-line2 bg-panel2 px-2.5 py-1 text-[12.5px] text-text focus:border-accent focus:outline-none';

interface EditorDraft {
  name: string;
  backend: Backend;
  configDir: string;
  keychainService: string;
  preLaunchCommand: string;
  codeMode: CodeMode;
  envRows: EnvRow[];
  models: string[] | null;
  isDefault: boolean;
  showQuota: boolean;
}

type BuildResult = { subscription: Subscription } | { error: string };

function isCoordinatorBackend(backend: Backend): backend is CoordinatorBackend {
  return isActiveCoordinator(backend);
}

function usesClaudeConfig(backend: Backend): boolean {
  return backend === 'deepseek';
}

function readCodeMode(env: Record<string, string>): CodeMode {
  const value = env[CODE_MODE_ENV];
  return value === '1' || value === '0' ? value : '';
}

function hiddenEnvKeys(backend: Backend, env: Record<string, string>): string[] {
  return usesClaudeConfig(backend) && readCodeMode(env) !== '' ? [CODE_MODE_ENV] : [];
}

function draftFrom(sub: Subscription): EditorDraft {
  return {
    name: sub.name,
    backend: sub.backend,
    configDir: sub.configDir ?? '',
    keychainService: sub.keychainService ?? '',
    preLaunchCommand: sub.preLaunchCommand ?? '',
    codeMode: usesClaudeConfig(sub.backend) ? readCodeMode(sub.env) : '',
    envRows: envRowsFrom(sub.env, hiddenEnvKeys(sub.backend, sub.env)),
    models: sub.models === null ? null : [...sub.models],
    isDefault: sub.isDefault,
    showQuota: sub.showQuota,
  };
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function catalogAliases(catalog: Catalog | null, backend: Backend): string[] {
  if (!catalog) {
    return [];
  }
  const coordinatorModels = isCoordinatorBackend(backend) ? (catalog.coordinators[backend]?.models ?? []) : [];
  const implementerModels = catalog.implementers[backend]?.models ?? [];
  return unique([...coordinatorModels, ...implementerModels].map((model) => model.alias));
}

function buildEnv(draft: EditorDraft): { env: Record<string, string> } | { error: string } {
  const env: Record<string, string> = {};
  for (const [index, row] of draft.envRows.entries()) {
    const key = row.key.trim();
    if (!key) {
      if (row.value) {
        return { error: `Variable ${index + 1} needs a name.` };
      }
      continue;
    }
    if (Object.hasOwn(env, key)) {
      return { error: `Env key ${key} is set twice.` };
    }
    env[key] = row.value;
  }
  if (!usesClaudeConfig(draft.backend) || draft.codeMode === '') {
    return { env };
  }
  if (Object.hasOwn(env, CODE_MODE_ENV)) {
    return { error: `Set ${CODE_MODE_ENV} with Code mode, not as a variable.` };
  }
  return { env: { [CODE_MODE_ENV]: draft.codeMode, ...env } };
}

function coordinatorAliases(catalog: Catalog | null, backend: Backend): string[] | null {
  if (!catalog || !isCoordinatorBackend(backend)) {
    return null;
  }
  return (catalog.coordinators[backend]?.models ?? []).map((model) => model.alias);
}

function modelsError(draft: EditorDraft, catalog: Catalog | null): string | null {
  if (draft.models === null) {
    return null;
  }
  if (draft.models.length === 0) {
    return 'Pick at least one model, or All models.';
  }
  const coordinatorModels = coordinatorAliases(catalog, draft.backend);
  if (coordinatorModels && !draft.models.some((model) => coordinatorModels.includes(model))) {
    return 'Pick at least one model this backend can coordinate with.';
  }
  return null;
}

function buildSubscription(base: Subscription, draft: EditorDraft, catalog: Catalog | null): BuildResult {
  const modelsProblem = modelsError(draft, catalog);
  if (modelsProblem) {
    return { error: modelsProblem };
  }
  const keychainService = draft.keychainService.trim();
  const built = buildEnv(draft);
  if ('error' in built) {
    return built;
  }
  return {
    subscription: {
      ...base,
      name: draft.name.trim(),
      backend: draft.backend,
      configDir: usesClaudeConfig(draft.backend) ? draft.configDir.trim() || null : null,
      ...(base.keychainService !== undefined || keychainService ? {
        keychainService: usesClaudeConfig(draft.backend) ? keychainService || null : null,
      } : {}),
      preLaunchCommand: draft.preLaunchCommand.trim() || null,
      env: built.env,
      models: draft.models,
      isDefault: draft.isDefault,
      showQuota: draft.showQuota,
    },
  };
}

interface FieldProps {
  label: string;
  hint?: ReactNode;
  children: (id: string, hintId: string | undefined) => ReactNode;
}

function Field({ label, hint, children }: FieldProps) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  return (
    <div className="space-y-1.5 px-4 py-3">
      <label htmlFor={id} className="block text-[13.5px] font-medium text-text">
        {label}
      </label>
      {children(id, hintId)}
      {hint && (
        <div id={hintId} className="text-[12px] text-muted">
          {hint}
        </div>
      )}
    </div>
  );
}

interface ModelChecklistProps {
  options: string[];
  models: string[] | null;
  onChange: (models: string[] | null) => void;
}

function ModelChecklist({ options, models, onChange }: ModelChecklistProps) {
  const headingId = useId();
  const allModels = models === null;

  const toggleModel = (alias: string, checked: boolean): void => {
    const current = models ?? options;
    const next = checked ? [...current, alias] : current.filter((m) => m !== alias);
    onChange(options.filter((option) => next.includes(option)));
  };

  return (
    <div role="group" aria-labelledby={headingId} className="space-y-2 px-4 py-3">
      <div id={headingId} className="text-[13.5px] font-medium text-text">
        Models
      </div>
      <label className="flex w-fit cursor-pointer items-center gap-2 text-[13px] text-text">
        <input
          type="checkbox"
          checked={allModels}
          onChange={(e) => onChange(e.target.checked ? null : options)}
          className="h-3.5 w-3.5 accent-accent"
        />
        <span>All models</span>
      </label>
      {options.length === 0 && <p className="m-0 text-[12px] text-muted">No models in the catalog.</p>}
      <div className="flex flex-wrap gap-x-4 gap-y-1.5 pl-5">
        {options.map((alias) => (
          <label
            key={alias}
            className={`flex items-center gap-2 font-mono text-[12.5px] ${
              allModels ? 'cursor-not-allowed text-muted' : 'cursor-pointer text-text'
            }`}
          >
            <input
              type="checkbox"
              checked={allModels || (models?.includes(alias) ?? false)}
              disabled={allModels}
              onChange={(e) => toggleModel(alias, e.target.checked)}
              className="h-3.5 w-3.5 accent-accent"
            />
            <span>{alias}</span>
          </label>
        ))}
      </div>
    </div>
  );
}

export interface SubscriptionEditorProps {
  subscription: Subscription;
  isNew: boolean;
  catalog: Catalog | null;
  onSave: (subscription: Subscription) => Promise<string | null>;
  onCancel: () => void;
}

export function SubscriptionEditor({ subscription, isNew, catalog, onSave, onCancel }: SubscriptionEditorProps) {
  const titleId = useId();
  const envHeadingId = useId();
  const [draft, setDraft] = useState<EditorDraft>(() => draftFrom(subscription));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const title = isNew ? 'Add subscription' : 'Edit subscription';
  const backendLabel = BACKEND_LABELS[draft.backend];
  const showClaudeConfig = usesClaudeConfig(draft.backend);
  const savedModels = draft.backend === subscription.backend ? (subscription.models ?? []) : [];
  const modelOptions = unique([...catalogAliases(catalog, draft.backend), ...savedModels]);
  const configDirChanged = !isNew && (subscription.configDir ?? '') !== draft.configDir.trim();

  const update = (patch: Partial<EditorDraft>): void => {
    setDraft((current) => ({ ...current, ...patch }));
  };

  const changeBackend = (backend: Backend): void => {
    update({ backend, configDir: '', keychainService: '', codeMode: '', models: null });
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const result = buildSubscription(subscription, draft, catalog);
    if ('error' in result) {
      setError(result.error);
      return;
    }
    setSaving(true);
    setError(null);
    const saveError = await onSave(result.subscription);
    setSaving(false);
    setError(saveError);
  };

  return (
    <form aria-labelledby={titleId} onSubmit={(event) => void handleSubmit(event)} className="space-y-3">
      <div className="flex items-baseline justify-between gap-3">
        <h2 id={titleId} className="m-0 text-[14px] font-semibold text-text">
          {title}
        </h2>
        {!isNew && <span className="text-[12px] text-muted">{backendLabel}</span>}
      </div>

      <div className="divide-y divide-line rounded-[12px] border border-line bg-panel">
        <Field label="Name">
          {(id) => (
            <input
              id={id}
              type="text"
              value={draft.name}
              maxLength={FIELD_LIMITS.name}
              autoComplete="off"
              placeholder="Claude · Work"
              onChange={(e) => update({ name: e.target.value })}
              className={INPUT_CLASS}
            />
          )}
        </Field>

        {isNew && (
          <Field label="Backend" hint="You cannot change the backend later.">
            {(id, hintId) => (
              <select
                id={id}
                aria-describedby={hintId}
                value={draft.backend}
                onChange={(e) => changeBackend(e.target.value as Backend)}
                className={SELECT_CLASS}
              >
                {ACTIVE_BACKENDS.map((backend) => (
                  <option key={backend} value={backend} className="bg-panel text-text">
                    {BACKEND_LABELS[backend]}
                  </option>
                ))}
              </select>
            )}
          </Field>
        )}

        {showClaudeConfig && (
          <Field
            label="Config folder"
            hint={
              configDirChanged
                ? 'Existing sessions on this subscription look for their history in the new folder.'
                : "Leave empty to use the default Claude Code folder (~/.claude)."
            }
          >
            {(id, hintId) => (
              <input
                id={id}
                type="text"
                aria-describedby={hintId}
                value={draft.configDir}
                maxLength={FIELD_LIMITS.configDir}
                autoComplete="off"
                spellCheck={false}
                placeholder="~/.claude"
                onChange={(e) => update({ configDir: e.target.value })}
                className={`${INPUT_CLASS} font-mono`}
              />
            )}
          </Field>
        )}

        {showClaudeConfig && (
          <Field label="Keychain service" hint="Optional macOS Keychain service name for implementer login. Enter the service name only.">
            {(id, hintId) => (
              <input
                id={id}
                type="text"
                aria-describedby={hintId}
                value={draft.keychainService}
                maxLength={FIELD_LIMITS.keychainService}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => update({ keychainService: event.target.value })}
                className={`${INPUT_CLASS} font-mono`}
              />
            )}
          </Field>
        )}

        <Field label="Pre-launch command" hint="Runs once with /bin/sh before the first session starts.">
          {(id, hintId) => (
            <input
              id={id}
              type="text"
              aria-describedby={hintId}
              value={draft.preLaunchCommand}
              maxLength={FIELD_LIMITS.preLaunchCommand}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => update({ preLaunchCommand: e.target.value })}
              className={`${INPUT_CLASS} font-mono`}
            />
          )}
        </Field>

        {showClaudeConfig && (
          <Field label="Code mode" hint={`Sets ${CODE_MODE_ENV}.`}>
            {(id, hintId) => (
              <select
                id={id}
                aria-describedby={hintId}
                value={draft.codeMode}
                onChange={(e) => update({ codeMode: e.target.value as CodeMode })}
                className={SELECT_CLASS}
              >
                {CODE_MODE_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value} className="bg-panel text-text">
                    {option.label}
                  </option>
                ))}
              </select>
            )}
          </Field>
        )}

        <div role="group" aria-labelledby={envHeadingId} className="space-y-2 px-4 py-3">
          <div id={envHeadingId} className="text-[13.5px] font-medium text-text">
            Environment variables
          </div>
          {draft.backend === 'codex' && (
            <p className="m-0 text-[12px] text-muted">Set <code>CODEX_HOME</code> to use a separate Codex folder signed into ChatGPT.</p>
          )}
          {draft.backend === 'opencode' && (
            <p className="m-0 text-[12px] text-muted">Set <code>XDG_DATA_HOME</code> to use a separate folder for your OpenCode Go login.</p>
          )}
          <EnvEditor rows={draft.envRows} onChange={(envRows) => update({ envRows })} />
        </div>

        <ModelChecklist options={modelOptions} models={draft.models} onChange={(models) => update({ models })} />

        <div className="space-y-3 px-4 py-3">
          <ToggleSwitch
            label="Default"
            description={`New ${backendLabel} sessions use this subscription first.`}
            checked={draft.isDefault}
            onChange={(isDefault) => update({ isDefault })}
          />
          <ToggleSwitch
            label="Show in Quota"
            description="Show its plan limits in the Quota panel."
            checked={draft.showQuota}
            onChange={(showQuota) => update({ showQuota })}
          />
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-[8px] border border-err/50 bg-err/10 px-3 py-2 text-[12.5px] text-err">
          {error}
        </div>
      )}

      <div className="flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-[8px] border border-line2 bg-panel2 px-3 py-1.5 text-[12.5px] font-medium text-muted hover:text-text"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={saving}
          className="rounded-[8px] border border-accent/60 bg-panel2 px-3 py-1.5 text-[12.5px] font-medium text-text hover:border-accent disabled:cursor-not-allowed disabled:opacity-50"
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </form>
  );
}
