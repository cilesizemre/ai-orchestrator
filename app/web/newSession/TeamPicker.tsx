import { cliCommand, scoreFor, type Catalog } from '../../shared/catalog.js';
import { implementerRouteKey } from '../../shared/implementerRoutes.js';
import type { LaunchPreview } from '../../shared/launchPreview.js';
import { resolveCoordinatorSubscription } from '../../shared/subscriptions.js';
import { formatAccountRoute } from '../format.js';
import { BACKEND_SWATCH } from '../settings/subscriptionList.js';
import { implementerLabel } from './implementerSelection.js';
import { ImplementerChainEditor } from './ImplementerChainEditor.js';
import {
  isCoordinatorMode,
  type CoordinatorMode,
  type Effort,
  type Subscription,
  type Team,
} from '../../shared/types.js';
import {
  ALL_EFFORTS,
  coordinatorFor,
  coordinatorModels,
  enabledCoordinatorSubscriptions,
  fitEffort,
} from './teamSelection.js';

export interface TeamPickerProps {
  catalog: Catalog;
  subscriptions: Subscription[];
  team: Team;
  onChange: (team: Team) => void;
  onSaveProfile?: () => void;
  saveProfileDisabled?: boolean;
  folded?: boolean;
  onToggleFold?: () => void;
  embedded?: boolean;
  implementerSource?: string;
  profile?: string;
  preview?: LaunchPreview | null;
  previewError?: string | null;
  previewPending?: boolean;
}

function CliLine({ hasImplementers, command, preview, error, pending }: {
  hasImplementers: boolean;
  command: string | null;
  preview?: LaunchPreview | null;
  error?: string | null;
  pending?: boolean;
}) {
  if (!hasImplementers) {
    return <p className="w-full px-1 text-[11.5px] text-muted">Terminal ai requires at least one implementer.</p>;
  }
  return (
    <>
      {command && (
        <code
          data-testid="cli-command"
          className="w-full whitespace-pre-wrap [overflow-wrap:anywhere] px-1 font-mono text-[11.5px] text-muted"
        >
          {command}
        </code>
      )}
      {pending && <p role="status" className="px-1 text-[11.5px] text-muted">Checking terminal launch…</p>}
      {error && <p role="status" className="whitespace-pre-wrap break-words px-1 text-[11.5px] text-warn">Terminal preview unavailable. {error}</p>}
      {!command && !pending && !error && <p className="px-1 text-[11.5px] text-muted">Terminal command unavailable for this team.</p>}
      {preview && (
        <ul aria-label="Terminal launch routes and warnings" className="w-full space-y-1 px-1 text-[11.5px] text-muted">
          {preview.routes.map(({ backend, transport, subscriptionId, accountName }) => (
            <li key={subscriptionId ? `${backend}@${subscriptionId}` : backend} title={subscriptionId} className="break-words">
              {subscriptionId ? formatAccountRoute(backend, subscriptionId, accountName) : backend} · {transport}
            </li>
          ))}
          {preview.warnings.map((warning, index) => <li key={index} className="break-words text-warn">{warning}</li>)}
        </ul>
      )}
    </>
  );
}

export function TeamPicker({
  catalog,
  subscriptions,
  team,
  onChange,
  onSaveProfile,
  saveProfileDisabled = false,
  folded = false,
  onToggleFold,
  embedded = false,
  implementerSource,
  profile,
  preview,
  previewError,
  previewPending,
}: TeamPickerProps) {
  const coordinatorChoices = enabledCoordinatorSubscriptions(subscriptions, catalog);
  const coordSubscription = resolveCoordinatorSubscription(subscriptions, team.coordinator);
  const coordSubscriptionName = coordSubscription?.name ?? team.coordinator.backend;
  const coordCatalog = catalog.coordinators[team.coordinator.backend];
  const coordModels = coordinatorModels(coordSubscription, coordCatalog);
  const activeCoordModel =
    coordModels.find((model) => model.alias === team.coordinator.model) ?? coordModels[0];
  const coordEfforts = activeCoordModel?.efforts ?? ALL_EFFORTS;
  const coordModes = coordCatalog.modes;
  const coordModeLabel =
    coordModes.find((option) => option.mode === team.coordinator.mode)?.label ?? team.coordinator.mode;
  const coordScore = activeCoordModel
    ? scoreFor(activeCoordModel.id, team.coordinator.effort, catalog.scores)
    : null;

  const hasNamedAccount = team.coordinator.subscriptionId !== undefined ||
    team.implementers.some(({ subscriptionId }) => subscriptionId !== undefined);
  const checkedPreview = previewPending || previewError ? null : preview;
  const canUseLegacyCommand = !hasNamedAccount && (!profile || checkedPreview != null);
  const command = checkedPreview?.command ?? (canUseLegacyCommand ? cliCommand(team, profile) : null);
  const terminalPreview = (
    <CliLine
      hasImplementers={team.implementers.length > 0}
      command={command}
      preview={checkedPreview}
      error={previewError}
      pending={previewPending}
    />
  );
  const cliLine = embedded ? <div className="grid gap-1 px-3 pb-2">{terminalPreview}</div> : terminalPreview;
  const saveProfileButton = onSaveProfile && (
    <button
      type="button"
      disabled={saveProfileDisabled}
      onClick={onSaveProfile}
      className="rounded-[7px] border border-line2 bg-panel2 px-2.5 py-1 text-[12px] normal-case tracking-normal text-muted hover:border-accent hover:text-text disabled:cursor-not-allowed disabled:opacity-50"
    >
      Save as session profile…
    </button>
  );

  const handleCoordSubscriptionChange = (nextId: string): void => {
    const next = coordinatorChoices.find((sub) => sub.id === nextId);
    if (!next) {
      return;
    }
    onChange({ ...team, coordinator: coordinatorFor(next, catalog, team.coordinator.mode) });
  };

  const handleCoordModelChange = (nextModelAlias: string): void => {
    const nextModel = coordModels.find((m) => m.alias === nextModelAlias);
    const nextEffort = fitEffort(team.coordinator.effort, nextModel, coordCatalog.defaultEffort);
    onChange({
      ...team,
      coordinator: {
        ...team.coordinator,
        model: nextModelAlias,
        effort: nextEffort,
      },
    });
  };

  const handleCoordEffortChange = (nextEffort: Effort): void => {
    onChange({
      ...team,
      coordinator: {
        ...team.coordinator,
        effort: nextEffort,
      },
    });
  };

  const handleCoordModeChange = (nextMode: CoordinatorMode): void => {
    onChange({
      ...team,
      coordinator: {
        ...team.coordinator,
        mode: nextMode,
      },
    });
  };

  if (folded) {
    const editTeamButton = onToggleFold && (
      <button
        type="button"
        aria-expanded={false}
        onClick={onToggleFold}
        className="rounded-[7px] border border-line2 bg-panel2 px-2.5 py-1 text-[12px] text-muted hover:border-accent hover:text-text"
      >
        Edit team ▾
      </button>
    );
    const coordinator = (
      <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-text">
        <span className={`h-2 w-2 shrink-0 rounded-full ${BACKEND_SWATCH[team.coordinator.backend]}`} />
        <span className="break-words">
          {[coordSubscriptionName, team.coordinator.model, team.coordinator.effort, coordModeLabel].join(' · ')}
        </span>
      </span>
    );
    const implementerChain = (
      <span className="flex flex-wrap items-center gap-1.5 text-muted">
        {team.implementers.map((item, idx) => (
          <span key={implementerRouteKey(item)} className="inline-flex items-center gap-1">
            {idx > 0 && <span className="text-dim">→</span>}
            <span className={`h-1.5 w-1.5 rounded-full ${BACKEND_SWATCH[item.backend]}`} />
            <span className="text-text" title={item.subscriptionId}>{implementerLabel(item, subscriptions)}</span>
            {item.maxEffort && <span className="text-[11px] text-dim">:{item.maxEffort}{item.allowFixed ? '+fixed' : ''}</span>}
          </span>
        ))}
        {embedded && team.implementers.length === 0 && <span className="text-text">None</span>}
      </span>
    );
    return (
      <div className="flex w-full max-w-[760px] flex-col gap-2">
        <div
          data-testid="team-picker-folded"
          className={embedded
            ? 'flex flex-wrap items-start gap-3 px-3.5 py-2.5 text-[12.5px]'
            : 'flex flex-wrap items-center gap-2 rounded-[12px] border border-line2 bg-panel px-3.5 py-2.5 text-[12.5px]'}
        >
          {embedded ? (
            <>
              <div className="flex min-w-0 grow basis-[170px] flex-col gap-0.5">
                <span className="text-[11.5px] text-muted">Coordinator</span>
                {coordinator}
              </div>
              <div className="flex min-w-0 grow basis-[150px] flex-col gap-0.5">
                <span className="text-[11.5px] text-muted">Implementer chain</span>
                {implementerChain}
                {implementerSource && <span className="text-[11px] text-muted">{implementerSource}</span>}
              </div>
            </>
          ) : (
            <>
              {coordinator}
              <span className="text-dim">|</span>
              {implementerChain}
              <span className="flex-1" />
            </>
          )}
          {onSaveProfile ? (
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {saveProfileButton}
              {editTeamButton}
            </div>
          ) : editTeamButton}
        </div>
        {embedded ? (
          <details className="mx-3.5 mb-2.5 border-t border-line">
            <summary className="cursor-pointer rounded pt-1.5 text-[11.5px] text-muted hover:text-text">Terminal preview</summary>
            <div className="grid gap-1 py-2">{terminalPreview}</div>
          </details>
        ) : cliLine}
      </div>
    );
  }

  return (
    <div className="flex w-full max-w-[760px] flex-col gap-2.5">
      <div className={embedded ? 'w-full' : 'w-full overflow-hidden rounded-[14px] border border-line2 bg-panel'}>
        <div className="flex items-center gap-2 border-b border-line px-3.5 py-2.5 text-[11.5px] uppercase tracking-[0.06em] text-dim">
          <span>Coordinator</span>
          <span className="flex-1" />
          {saveProfileButton}
          {onToggleFold && (
            <button
              type="button"
              aria-expanded={true}
              onClick={onToggleFold}
              className="text-[11.5px] normal-case tracking-normal text-muted hover:text-text"
            >
              Fold ▴
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2.5 border-b border-line px-3.5 py-2.5 text-[13px]">
          <span className="inline-flex min-w-[96px] items-center gap-2 font-semibold text-text">
            <span className={`h-2 w-2 shrink-0 rounded-full ${BACKEND_SWATCH[team.coordinator.backend]}`} />
            <select
              aria-label="Coordinator subscription"
              value={coordSubscription?.id ?? ''}
              onChange={(event) => handleCoordSubscriptionChange(event.target.value)}
              className="cursor-pointer rounded-[7px] border border-line2 bg-panel2 px-2 py-1 text-[12.5px] font-semibold text-text focus:border-accent focus:outline-none"
            >
              {coordinatorChoices.map((sub) => (
                <option key={sub.id} value={sub.id} className="bg-panel text-text">
                  {sub.name}
                </option>
              ))}
            </select>
          </span>

          <span className="text-[11px] uppercase tracking-[0.05em] text-dim">Model</span>
          <select
            aria-label="Coordinator model"
            value={activeCoordModel?.alias ?? team.coordinator.model}
            onChange={(event) => handleCoordModelChange(event.target.value)}
            className="cursor-pointer rounded-[9px] border border-line2 bg-panel2 px-2.5 py-1 text-[12.5px] text-text focus:border-accent focus:outline-none"
          >
            {coordModels.map((model) => (
              <option key={model.alias} value={model.alias} className="bg-panel text-text">
                {model.alias}
              </option>
            ))}
          </select>

          <span className="text-[11px] uppercase tracking-[0.05em] text-dim">Effort</span>
          <select
            aria-label="Coordinator effort"
            value={team.coordinator.effort}
            onChange={(event) => handleCoordEffortChange(event.target.value as Effort)}
            className="cursor-pointer rounded-[9px] border border-line2 bg-panel2 px-2.5 py-1 text-[12.5px] text-text focus:border-accent focus:outline-none"
          >
            {coordEfforts.map((effort) => (
              <option key={effort} value={effort} className="bg-panel text-text">
                {effort}
              </option>
            ))}
          </select>

          <span className="text-[11px] uppercase tracking-[0.05em] text-dim">Mode</span>
          <select
            aria-label="Coordinator mode"
            value={team.coordinator.mode}
            onChange={(event) => {
              if (isCoordinatorMode(event.target.value)) {
                handleCoordModeChange(event.target.value);
              }
            }}
            className="cursor-pointer rounded-[9px] border border-line2 bg-panel2 px-2.5 py-1 text-[12.5px] text-text focus:border-accent focus:outline-none"
          >
            {coordModes.map((option) => (
              <option
                key={option.mode}
                value={option.mode}
                title={option.description}
                className="bg-panel text-text"
              >
                {option.label}
              </option>
            ))}
          </select>

          <span
            data-testid="coordinator-score"
            className="rounded-full bg-accent/15 px-2.5 py-0.5 text-[11.5px] font-semibold text-accent tabular-nums"
          >
            score {coordScore !== null ? coordScore : '—'}
          </span>

          <span className="ml-auto hidden text-[12px] text-muted xl:inline">
            plans, picks model and effort, reviews
          </span>
        </div>

        <ImplementerChainEditor
          allowEmpty
          catalog={catalog}
          subscriptions={subscriptions}
          implementers={team.implementers}
          onChange={(implementers) => onChange({ ...team, implementers })}
        />
      </div>

      {cliLine}
    </div>
  );
}
