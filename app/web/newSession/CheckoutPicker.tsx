import type { CheckoutChoice } from '../../shared/types.js';

export interface CheckoutPickerProps {
  value: CheckoutChoice;
  currentBranch?: string;
  isPlainFolder?: boolean;
  worktreeHintId?: string;
  slugPreview?: string;
  slugProblemId?: string;
  onChange: (choice: CheckoutChoice) => void;
}

export function CheckoutPicker({ value, currentBranch, isPlainFolder, worktreeHintId, slugPreview, slugProblemId, onChange }: CheckoutPickerProps) {
  const handleKindChange = (kind: string): void => {
    if (kind === 'current') {
      onChange({ kind: 'current' });
      return;
    }
    if (!worktreeHintId) {
      onChange({ kind: 'worktree', ...(value.kind === 'worktree' && value.slug ? { slug: value.slug } : {}) });
    }
  };

  return (
    <div className="inline-flex flex-wrap items-center gap-1.5">
      <label className="inline-flex items-center gap-1.5 rounded-[9px] border border-line2 bg-panel2 px-2.5 py-1 text-[12.5px] text-text">
        <span aria-hidden="true">⎇</span>
        <select
          aria-label="Checkout"
          aria-describedby={worktreeHintId}
          value={value.kind}
          onChange={(event) => handleKindChange(event.target.value)}
          className="cursor-pointer bg-transparent text-[12.5px] text-text focus:outline-none"
        >
          <option value="worktree" disabled={Boolean(worktreeHintId)} className="bg-panel text-text">
            New worktree
          </option>
          <option value="current" className="bg-panel text-text">
            {isPlainFolder ? 'Current folder' : currentBranch ? `Current checkout (${currentBranch})` : 'Current checkout'}
          </option>
        </select>
      </label>

      {value.kind === 'worktree' && (
        <label className="inline-flex items-center rounded-[9px] border border-line bg-panel2/70 px-2 py-1 font-mono text-[11.5px] text-muted">
          <span className="select-none text-dim">ai/</span>
          <input
            type="text"
            aria-label="Worktree slug"
            aria-invalid={slugProblemId ? true : undefined}
            aria-describedby={slugProblemId}
            value={value.slug ?? ''}
            placeholder={slugPreview || 'auto'}
            onChange={(event) => onChange({ kind: 'worktree', slug: event.target.value })}
            className="w-[140px] bg-transparent font-mono text-[11.5px] text-text placeholder:text-dim focus:outline-none"
          />
        </label>
      )}
    </div>
  );
}
