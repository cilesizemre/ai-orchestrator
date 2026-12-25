import { useEffect, useId, useRef, useState } from 'react';
import { SESSION_PROFILE_NAME_LIMIT } from '../../shared/types.js';
import { useDialogEscapeLayer } from '../layout/escapeStack.js';

export function SaveSessionProfileDialog({ problem, onSave, onClose }: {
  problem: string | null;
  onSave: (name: string) => Promise<string | null>;
  onClose: () => void;
}) {
  const headingId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const pending = useRef(false);
  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmedName = name.trim();
  useDialogEscapeLayer(dialogRef);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    return () => {
      if (!dialog.open) return;
      if (typeof dialog.close === 'function') dialog.close();
      else dialog.removeAttribute('open');
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={headingId}
      onCancel={(event) => { event.preventDefault(); if (!pending.current) onClose(); }}
      className="m-auto w-full max-w-[420px] rounded-[12px] border border-line2 bg-panel p-0 text-text shadow-xl backdrop:bg-black/60"
    >
      <form
        className="space-y-4 p-5"
        onSubmit={(event) => {
          event.preventDefault();
          if (!trimmedName || problem || pending.current) return;
          pending.current = true;
          setSaving(true);
          setError(null);
          void onSave(trimmedName).then((saveError) => {
            if (saveError === null) return;
            pending.current = false;
            setSaving(false);
            setError(saveError);
          });
        }}
      >
        <h2 id={headingId} className="m-0 text-[15px] font-semibold">Save as session profile</h2>
        <label className="grid gap-1.5 text-[13px]">
          Profile name
          <input
            autoFocus
            required
            value={name}
            maxLength={SESSION_PROFILE_NAME_LIMIT}
            onChange={(event) => {
              setName(event.target.value);
              setError(null);
            }}
            disabled={saving}
            className="w-full rounded-[8px] border border-line2 bg-panel2 px-3 py-2"
          />
        </label>
        {problem && <p role="status" className="m-0 text-[12px] text-warn">{problem}</p>}
        {error && <p role="alert" className="m-0 text-[12px] text-err">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" disabled={saving} onClick={onClose} className="rounded-[8px] border border-line2 px-3 py-1.5 text-[12px]">
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving || !trimmedName || Boolean(problem)}
            className="rounded-[8px] border border-accent/60 bg-panel2 px-3 py-1.5 text-[12px] font-medium hover:border-accent disabled:opacity-50"
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
