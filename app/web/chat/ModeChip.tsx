import { isCoordinatorMode, type CoordinatorMode, type SessionMeta } from '../../shared/types.js';
import { useCatalog } from '../state/catalog.js';

export interface ModeChipProps {
  session: SessionMeta;
  disabled: boolean;
  onChange: (mode: CoordinatorMode) => void;
}

export function ModeChip({ session, disabled, onChange }: ModeChipProps) {
  const catalog = useCatalog();
  const modes = catalog?.coordinators[session.team.coordinator.backend]?.modes ?? null;
  const isDisabled = disabled || modes === null;
  const activeMode = modes?.find((option) => option.mode === session.mode);

  return (
    <select
      aria-label="Permission mode"
      data-testid="mode-chip"
      value={session.mode}
      disabled={isDisabled}
      title={activeMode ? `${activeMode.label} — ${activeMode.description}` : undefined}
      onChange={(event) => {
        if (isCoordinatorMode(event.target.value)) {
          onChange(event.target.value);
        }
      }}
      className="max-w-full shrink-0 cursor-pointer rounded-full border border-line bg-panel2 px-2.5 py-[3px] text-[12px] text-text focus:border-accent focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
    >
      {modes ? (
        modes.map((option) => (
          <option
            key={option.mode}
            value={option.mode}
            title={option.description}
            className="bg-panel text-text"
          >
            {option.label}
          </option>
        ))
      ) : (
        <option value={session.mode} className="bg-panel text-text">
          {session.mode}
        </option>
      )}
    </select>
  );
}
