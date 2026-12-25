import { useEffect, useId, useRef, useState } from 'react';
import { MAX_SESSION_TITLE_LENGTH, normalizeSessionTitle } from '../../shared/sessionTitle.js';
import type { SessionMeta } from '../../shared/types.js';
import { useDialogEscapeLayer } from '../layout/escapeStack.js';
import { useAppStore } from '../state/store.js';
import { wsClient } from '../state/wsClient.js';

export function RenameSessionDialog({ session, onClose }: { session: SessionMeta; onClose: () => void }) {
  const headingId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const pending = useRef<string | null>(null);
  const connection = useAppStore((state) => state.connection);
  const [title, setTitle] = useState(session.title);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const validTitle = normalizeSessionTitle(title);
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

  useEffect(() => {
    const stopEvents = wsClient.onEvent((event) => {
      if (!pending.current) return;
      if (event.type === 'session.updated' && event.requestId === pending.current && event.session.id === session.id) {
        pending.current = null;
        onClose();
      } else if (event.type === 'command.error' && event.requestId === pending.current) {
        pending.current = null;
        setSaving(false);
        setError(event.message);
      }
    });
    const stopConnection = wsClient.onState((state) => {
      if (state === 'connected' || !pending.current) return;
      pending.current = null;
      setSaving(false);
      setError('The connection was interrupted. Check the session title before trying again.');
    });
    return () => { stopEvents(); stopConnection(); };
  }, [onClose, session.id]);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={headingId}
      onCancel={(event) => { event.preventDefault(); if (!saving) onClose(); }}
      className="m-auto w-full max-w-[420px] rounded-[12px] border border-line2 bg-panel p-0 text-text shadow-xl backdrop:bg-black/60"
    >
      <form
        className="space-y-4 p-5"
        onSubmit={(event) => {
          event.preventDefault();
          if (!validTitle || pending.current || connection !== 'connected') return;
          setError('');
          setSaving(true);
          pending.current = wsClient.send({ type: 'session.rename', sessionId: session.id, title: validTitle });
        }}
      >
        <h2 id={headingId} className="m-0 text-[15px] font-semibold">Rename session</h2>
        <label className="grid gap-1.5 text-[13px]">
          Session title
          <input
            autoFocus
            required
            value={title}
            maxLength={MAX_SESSION_TITLE_LENGTH}
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => setTitle(event.target.value)}
            disabled={saving}
            className="w-full rounded-[8px] border border-line2 bg-panel2 px-3 py-2"
          />
        </label>
        {error && <p role="alert" className="text-[12px] text-err">{error}</p>}
        {connection !== 'connected' && <p className="text-[12px] text-muted">Reconnect to save the title.</p>}
        <div className="flex justify-end gap-2">
          <button type="button" disabled={saving} onClick={onClose} className="rounded-[8px] border border-line2 px-3 py-1.5 text-[12px]">
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving || !validTitle || connection !== 'connected'}
            className="rounded-[8px] border border-accent/60 bg-panel2 px-3 py-1.5 text-[12px] font-medium hover:border-accent disabled:opacity-50"
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
