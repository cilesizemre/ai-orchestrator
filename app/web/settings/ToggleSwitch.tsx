import { useId } from 'react';

export interface SwitchProps {
  id?: string;
  label?: string;
  describedBy?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}

export function Switch({ id, label, describedBy, checked, disabled = false, onChange }: SwitchProps) {
  const fallbackId = useId();
  const inputId = id ?? fallbackId;

  return (
    <div className="relative inline-flex shrink-0 items-center">
      <input
        type="checkbox"
        role="switch"
        id={inputId}
        checked={checked}
        disabled={disabled}
        aria-label={label}
        aria-describedby={describedBy}
        onChange={(e) => onChange(e.target.checked)}
        className="sr-only peer"
      />
      <label
        htmlFor={inputId}
        className={`inline-flex h-5 w-9 items-center rounded-full border transition-colors peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent ${
          checked ? 'border-accent bg-accent' : 'border-line2 bg-panel2'
        } ${disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'}`}
      >
        <span
          aria-hidden="true"
          className={`ml-0.5 h-3.5 w-3.5 rounded-full transition-transform ${
            checked ? 'translate-x-4 bg-win' : 'translate-x-0 bg-muted'
          }`}
        />
      </label>
    </div>
  );
}

export interface ToggleSwitchProps {
  label: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}

export function ToggleSwitch({
  label,
  description,
  checked,
  disabled = false,
  onChange,
}: ToggleSwitchProps) {
  const id = useId();
  const descriptionId = `${id}-desc`;

  return (
    <div className="flex items-center justify-between gap-4">
      <div className={disabled ? 'opacity-50' : undefined}>
        <label
          htmlFor={id}
          className={`block text-[13.5px] font-medium text-text ${
            disabled ? 'cursor-not-allowed' : 'cursor-pointer'
          }`}
        >
          {label}
        </label>
        <div id={descriptionId} className="text-[12px] text-muted">
          {description}
        </div>
      </div>
      <Switch
        id={id}
        describedBy={descriptionId}
        checked={checked}
        disabled={disabled}
        onChange={onChange}
      />
    </div>
  );
}
