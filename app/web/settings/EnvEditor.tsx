import { useState } from 'react';
import { isSecretEnvKey } from '../../shared/subscriptions.js';

export interface EnvRow {
  rowId: string;
  key: string;
  value: string;
}

export const ENV_VALUE_MAX_LENGTH = 8192;

export function envRowsFrom(env: Record<string, string>, hiddenKeys: readonly string[]): EnvRow[] {
  return Object.entries(env)
    .filter(([key]) => !hiddenKeys.includes(key))
    .map(([key, value]) => ({ rowId: crypto.randomUUID(), key, value }));
}

export interface EnvEditorProps {
  rows: EnvRow[];
  onChange: (rows: EnvRow[]) => void;
}

const INPUT_CLASS =
  'min-w-0 rounded-[8px] border border-line2 bg-panel2 px-2.5 py-1.5 font-mono text-[12.5px] text-text placeholder:text-dim focus:border-accent focus:outline-none';
const SMALL_BUTTON_CLASS =
  'shrink-0 rounded-[8px] border border-line2 bg-panel2 px-2.5 py-1 text-[12px] text-muted hover:text-text';

function rowLabel(row: EnvRow, index: number): string {
  return row.key.trim() || `variable ${index + 1}`;
}

export function EnvEditor({ rows, onChange }: EnvEditorProps) {
  const [revealed, setRevealed] = useState<ReadonlySet<string>>(new Set());

  const updateRow = (rowId: string, patch: Partial<Omit<EnvRow, 'rowId'>>): void => {
    onChange(rows.map((row) => (row.rowId === rowId ? { ...row, ...patch } : row)));
  };

  const removeRow = (rowId: string): void => {
    onChange(rows.filter((row) => row.rowId !== rowId));
  };

  const addRow = (): void => {
    onChange([...rows, { rowId: crypto.randomUUID(), key: '', value: '' }]);
  };

  const toggleReveal = (rowId: string): void => {
    setRevealed((current) => {
      const next = new Set(current);
      if (next.has(rowId)) {
        next.delete(rowId);
      } else {
        next.add(rowId);
      }
      return next;
    });
  };

  return (
    <div className="space-y-2">
      {rows.length === 0 && <p className="m-0 text-[12px] text-muted">No variables.</p>}
      {rows.map((row, index) => {
        const label = rowLabel(row, index);
        const secret = isSecretEnvKey(row.key);
        const shown = revealed.has(row.rowId);
        return (
          <div key={row.rowId} className="flex items-center gap-2">
            <input
              type="text"
              aria-label={`Variable ${index + 1} name`}
              placeholder="NAME"
              value={row.key}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => updateRow(row.rowId, { key: e.target.value })}
              className={`${INPUT_CLASS} w-[38%]`}
            />
            <input
              type={secret && !shown ? 'password' : 'text'}
              aria-label={row.key.trim() ? `Value of ${row.key.trim()}` : `Variable ${index + 1} value`}
              placeholder="value"
              value={row.value}
              maxLength={ENV_VALUE_MAX_LENGTH}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => updateRow(row.rowId, { value: e.target.value })}
              className={`${INPUT_CLASS} flex-1`}
            />
            {secret && (
              <button
                type="button"
                aria-label={`${shown ? 'Hide' : 'Show'} value of ${label}`}
                aria-pressed={shown}
                onClick={() => toggleReveal(row.rowId)}
                className={`${SMALL_BUTTON_CLASS} w-[52px]`}
              >
                {shown ? 'Hide' : 'Show'}
              </button>
            )}
            <button
              type="button"
              aria-label={`Remove ${label}`}
              onClick={() => removeRow(row.rowId)}
              className={`${SMALL_BUTTON_CLASS} hover:border-err hover:text-err`}
            >
              Remove
            </button>
          </div>
        );
      })}
      <button type="button" onClick={addRow} className={SMALL_BUTTON_CLASS}>
        Add variable
      </button>
    </div>
  );
}
