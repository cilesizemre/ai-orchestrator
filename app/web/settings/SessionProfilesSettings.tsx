import { useEffect, useId, useRef, useState } from 'react';
import type { Catalog } from '../../shared/catalog.js';
import { useDialogEscapeLayer } from '../layout/escapeStack.js';
import { SESSION_PROFILE_NAME_LIMIT, isCoordinatorMode, type SessionProfile, type Subscription } from '../../shared/types.js';
import { ImplementerChainEditor } from '../newSession/ImplementerChainEditor.js';
import { implementerLabel, sessionProfileImplementerProblem } from '../newSession/implementerSelection.js';
import {
  coordinatorFor,
  coordinatorModels,
  enabledCoordinatorSubscriptions,
  fitEffort,
  sessionProfileCoordinatorProblem,
} from '../newSession/teamSelection.js';
import { useCatalog } from '../state/catalog.js';
import { isSettingsSaveError, useAppStore } from '../state/store.js';
import { BACKEND_LABELS } from './subscriptionList.js';

const BUTTON_CLASS =
  'rounded-[8px] border border-line2 bg-panel2 px-3 py-1.5 text-[12px] font-medium text-text hover:border-accent disabled:cursor-not-allowed disabled:opacity-50';
const CONTROL_CLASS =
  'w-full rounded-[8px] border border-line2 bg-panel2 px-2.5 py-1.5 text-[13px] text-text focus:border-accent focus:outline-none';
const FIELD_CLASS = 'flex min-w-0 flex-col gap-1 text-[12px] font-medium text-muted';

function SessionProfileEditor({ initial, catalog, subscriptions, isNew, onSave, onCancel }: {
  initial: SessionProfile;
  catalog: Catalog;
  subscriptions: Subscription[];
  isNew: boolean;
  onSave: (profile: SessionProfile) => Promise<string | null>;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [inheritImplementers, setInheritImplementers] = useState(initial.implementers === undefined);
  const [implementers, setImplementers] = useState(initial.implementers ?? []);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const titleId = useId();
  const { coordinator } = draft;
  const coordCatalog = catalog.coordinators[coordinator.backend];
  const choices = enabledCoordinatorSubscriptions(subscriptions, catalog);
  const selected = choices.find((sub) => sub.id === coordinator.subscriptionId && sub.backend === coordinator.backend);
  const models = selected ? coordinatorModels(selected, coordCatalog) : [];
  const model = models.find((entry) => entry.alias === coordinator.model);
  const efforts = model?.efforts ?? [];
  const modes = coordCatalog.modes;
  const coordinatorProblem = sessionProfileCoordinatorProblem(coordinator, subscriptions, catalog);
  const implementerProblem = inheritImplementers ? null : sessionProfileImplementerProblem(implementers, subscriptions);
  const problem = coordinatorProblem || implementerProblem;
  const name = draft.name.trim();

  return (
    <form
      aria-labelledby={titleId}
      className="space-y-4 rounded-[12px] border border-line2 bg-panel p-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (saving || !name || problem) return;
        setSaving(true);
        setError(null);
        void onSave({ name, coordinator, ...(inheritImplementers ? {} : { implementers }) }).then((saveError) => {
          setError(saveError);
          setSaving(false);
        });
      }}
    >
      <h2 id={titleId} className="m-0 text-[15px] font-semibold text-text">
        {isNew ? 'Add session profile' : 'Edit session profile'}
      </h2>
      <fieldset disabled={saving} className="grid min-w-0 grid-cols-1 gap-3 p-0 sm:grid-cols-2">
        <div className={FIELD_CLASS}>
          <label htmlFor={titleId + '-name'}>Name</label>
          <input
            id={titleId + '-name'}
            autoFocus
            required
            maxLength={SESSION_PROFILE_NAME_LIMIT}
            value={draft.name}
            onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            className={CONTROL_CLASS}
          />
        </div>
        <div className={FIELD_CLASS}>
          <label htmlFor={titleId + '-subscription'}>Coordinator subscription</label>
          <select
            id={titleId + '-subscription'}
            value={coordinator.subscriptionId}
            onChange={(event) => {
              const next = choices.find((sub) => sub.id === event.target.value);
              if (next) {
                const mode = next.backend === coordinator.backend ? coordinator.mode : catalog.coordinators[next.backend].defaultMode;
                setDraft({ ...draft, coordinator: coordinatorFor(next, catalog, mode) });
              }
            }}
            className={CONTROL_CLASS}
          >
            {!selected && <option value={coordinator.subscriptionId} disabled>
              {subscriptions.find((sub) => sub.id === coordinator.subscriptionId)?.name ?? coordinator.subscriptionId} (unavailable)
            </option>}
            {choices.map((sub) => <option key={sub.id} value={sub.id}>{sub.name} · {BACKEND_LABELS[sub.backend]}</option>)}
          </select>
        </div>
        <div className={FIELD_CLASS}>
          <label htmlFor={titleId + '-model'}>Model</label>
          <select
            id={titleId + '-model'}
            value={coordinator.model}
            disabled={models.length === 0}
            onChange={(event) => {
              const next = models.find((entry) => entry.alias === event.target.value);
              if (next) {
                const effort = fitEffort(coordinator.effort, next, coordCatalog.defaultEffort);
                setDraft({ ...draft, coordinator: { ...coordinator, model: next.alias, effort } });
              }
            }}
            className={CONTROL_CLASS}
          >
            {!model && <option value={coordinator.model} disabled>{coordinator.model} (unavailable)</option>}
            {models.map((entry) => <option key={entry.alias} value={entry.alias}>{entry.alias}</option>)}
          </select>
        </div>
        <div className={FIELD_CLASS}>
          <label htmlFor={titleId + '-effort'}>Effort</label>
          <select
            id={titleId + '-effort'}
            value={coordinator.effort}
            disabled={efforts.length === 0}
            onChange={(event) => {
              const next = efforts.find((effort) => effort === event.target.value);
              if (next) setDraft({ ...draft, coordinator: { ...coordinator, effort: next } });
            }}
            className={CONTROL_CLASS}
          >
            {!efforts.includes(coordinator.effort) && (
              <option value={coordinator.effort} disabled>{coordinator.effort} (unavailable)</option>
            )}
            {efforts.map((effort) => <option key={effort} value={effort}>{effort}</option>)}
          </select>
        </div>
        <div className={FIELD_CLASS}>
          <label htmlFor={titleId + '-mode'}>Mode</label>
          <select
            id={titleId + '-mode'}
            value={coordinator.mode}
            disabled={!selected}
            onChange={(event) => {
              const { value } = event.target;
              if (isCoordinatorMode(value)) setDraft({ ...draft, coordinator: { ...coordinator, mode: value } });
            }}
            className={CONTROL_CLASS}
          >
            {!modes.some((mode) => mode.mode === coordinator.mode) && (
              <option value={coordinator.mode} disabled>{coordinator.mode} (unavailable)</option>
            )}
            {modes.map((mode) => <option key={mode.mode} value={mode.mode}>{mode.label}</option>)}
          </select>
        </div>
      </fieldset>
      <fieldset disabled={saving} className="min-w-0 space-y-2 border-0 p-0">
        <legend className="text-[13px] font-medium text-text">Implementer chain</legend>
        <label className="flex w-fit items-center gap-2 text-[12px] text-muted">
          <input type="checkbox" checked={inheritImplementers} onChange={(event) => setInheritImplementers(event.target.checked)} />
          Use repository defaults
        </label>
        {!inheritImplementers && (
          <div className="rounded-[8px] border border-line2">
            <ImplementerChainEditor
              catalog={catalog}
              subscriptions={subscriptions}
              implementers={implementers}
              onChange={setImplementers}
              allowEmpty
            />
          </div>
        )}
      </fieldset>
      {coordinatorProblem && <p role="status" className="m-0 text-[12px] text-warn">{coordinatorProblem}</p>}
      {implementerProblem && <p role="status" className="m-0 text-[12px] text-warn">{implementerProblem}</p>}
      {error && <p role="alert" className="m-0 text-[12px] text-err">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onCancel} disabled={saving} className={BUTTON_CLASS}>Cancel</button>
        <button type="submit" disabled={saving || !name || Boolean(problem)} className={BUTTON_CLASS}>Save</button>
      </div>
    </form>
  );
}

function DeleteSessionProfileDialog({ name, onCancel, onDelete }: {
  name: string;
  onCancel: () => void;
  onDelete: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useDialogEscapeLayer(ref);
  useEffect(() => {
    if (ref.current && !ref.current.open) ref.current.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onCancel={onCancel}
      className="m-auto w-full max-w-[420px] rounded-[12px] border border-line2 bg-panel p-5 text-text shadow-xl backdrop:bg-black/60"
    >
      <h2 id={titleId} className="m-0 text-[15px] font-semibold">Delete session profile?</h2>
      <p className="my-3 break-words text-[13px] text-muted">“{name}” will be removed from the session profile picker.</p>
      <div className="flex justify-end gap-2">
        <button type="button" autoFocus onClick={onCancel} className={BUTTON_CLASS}>Cancel</button>
        <button type="button" onClick={onDelete} className="rounded-[8px] border border-err/50 bg-err/15 px-3 py-1.5 text-[12px] font-medium text-err hover:bg-err/25">Delete</button>
      </div>
    </dialog>
  );
}

export function SessionProfilesSettings() {
  const settings = useAppStore((state) => state.settings);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const catalog = useCatalog();
  const [editor, setEditor] = useState<{ id: string; initial: SessionProfile; isNew: boolean } | null>(null);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const profiles = settings?.sessionProfiles ?? {};
  const subscriptions = settings?.subscriptions ?? [];
  const choices = catalog ? enabledCoordinatorSubscriptions(subscriptions, catalog) : [];
  const firstChoice = choices.find((sub) => sub.isDefault) ?? choices[0];
  const pendingDelete = pendingDeleteId ? profiles[pendingDeleteId] : undefined;

  const addProfile = (): void => {
    if (!firstChoice || !catalog) return;
    setEditor({
      id: crypto.randomUUID(),
      initial: { name: '', coordinator: coordinatorFor(firstChoice, catalog, catalog.coordinators[firstChoice.backend].defaultMode) },
      isNew: true,
    });
  };

  const saveProfile = async (id: string, profile: SessionProfile | null): Promise<string | null> => {
    const result = await updateSettings({ sessionProfiles: { [id]: profile } });
    return isSettingsSaveError(result) ? result.error : null;
  };

  const deleteProfile = async (id: string): Promise<void> => {
    setPendingDeleteId(null);
    setDeleting(true);
    setError(await saveProfile(id, null));
    setDeleting(false);
  };

  if (editor && catalog) {
    return (
      <SessionProfileEditor
        key={editor.id}
        initial={editor.initial}
        catalog={catalog}
        subscriptions={subscriptions}
        isNew={editor.isNew}
        onCancel={() => setEditor(null)}
        onSave={async (profile) => {
          const saveError = await saveProfile(editor.id, profile);
          if (!saveError) {
            setEditor(null);
            setError(null);
          }
          return saveError;
        }}
      />
    );
  }

  return (
    <section aria-labelledby="session-profiles-heading" className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h2 id="session-profiles-heading" className="m-0 text-[15px] font-semibold text-text">Session Profiles</h2>
        <button type="button" disabled={deleting || !firstChoice} onClick={addProfile} className={BUTTON_CLASS}>
          Add session profile
        </button>
      </div>
      {error && <p role="alert" className="m-0 text-[12px] text-err">{error}</p>}
      {settings && catalog && !firstChoice && (
        <p className="m-0 text-[12px] text-warn">Enable a coordinator account in Subscriptions to add a session profile.</p>
      )}
      {Object.keys(profiles).length === 0 ? (
        <p className="m-0 text-[13px] text-muted">No session profiles yet.</p>
      ) : (
        <ul aria-label="Session Profiles" className="m-0 list-none divide-y divide-line rounded-[12px] border border-line bg-panel p-0">
          {Object.entries(profiles).map(([id, profile]) => {
            const { coordinator, name } = profile;
            const subscription = subscriptions.find((sub) => sub.id === coordinator.subscriptionId);
            const mode = catalog?.coordinators[coordinator.backend].modes.find((item) => item.mode === coordinator.mode);
            const coordinatorProblem = catalog ? sessionProfileCoordinatorProblem(coordinator, subscriptions, catalog) : null;
            const problem = coordinatorProblem ?? sessionProfileImplementerProblem(profile.implementers, subscriptions);
            const chain = profile.implementers?.map((route) =>
              [route.subscriptionId ? implementerLabel(route, subscriptions) : BACKEND_LABELS[route.backend],
                route.maxEffort ? `${route.maxEffort}${route.allowFixed ? '+fixed' : ''}` : null].filter(Boolean).join(' · '),
            ).join(' → ');
            return (
              <li key={id} aria-label={name} className="flex flex-wrap items-center gap-2 px-4 py-3">
                <div className="min-w-0 flex-1 basis-[180px]">
                  <p className="m-0 break-words text-[13px] font-medium text-text">{name}</p>
                  <p className="m-0 break-words text-[12px] text-muted">
                    {[subscription?.name ?? 'Unavailable subscription', coordinator.model, coordinator.effort, mode?.label ?? coordinator.mode].join(' · ')}
                  </p>
                  <p className="m-0 break-words text-[12px] text-muted">
                    {chain === undefined ? 'Implementers from repository' : chain || 'Coordinator only'}
                  </p>
                  {problem && <p className="m-0 break-words text-[12px] text-warn">{problem}</p>}
                </div>
                <button
                  type="button"
                  aria-label={`Edit ${name}`}
                  disabled={!catalog || deleting}
                  onClick={() => setEditor({ id, initial: profile, isNew: false })}
                  className={BUTTON_CLASS}
                >Edit</button>
                <button
                  type="button"
                  aria-label={`Delete ${name}`}
                  disabled={deleting}
                  onClick={() => setPendingDeleteId(id)}
                  className={BUTTON_CLASS}
                >Delete</button>
              </li>
            );
          })}
        </ul>
      )}
      {pendingDelete && pendingDeleteId && (
        <DeleteSessionProfileDialog
          name={pendingDelete.name}
          onCancel={() => setPendingDeleteId(null)}
          onDelete={() => void deleteProfile(pendingDeleteId)}
        />
      )}
    </section>
  );
}
