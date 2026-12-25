import { useEffect, useId, useRef } from 'react';
import { useDialogEscapeLayer } from '../layout/escapeStack.js';

export interface DeleteSubscriptionDialogProps {
  name: string;
  sessionCount: number;
  enabled: boolean;
  onCancel: () => void;
  onDelete: () => void;
  onDisable: () => void;
}

const SECONDARY_BUTTON_CLASS =
  'rounded-[8px] border border-line2 bg-panel2 px-3 py-1.5 text-[12.5px] font-medium text-muted hover:text-text';
const DANGER_BUTTON_CLASS =
  'rounded-[8px] border border-err/60 bg-err/15 px-3 py-1.5 text-[12.5px] font-medium text-err hover:bg-err/25';
const PRIMARY_BUTTON_CLASS =
  'rounded-[8px] border border-accent/60 bg-panel2 px-3 py-1.5 text-[12.5px] font-medium text-text hover:border-accent';

function sessionsUseIt(sessionCount: number): string {
  return sessionCount === 1
    ? '1 session uses this subscription.'
    : `${sessionCount} sessions use this subscription.`;
}

const DELETE_SESSIONS_FIRST = 'Delete those sessions first.';
const DELETE_SESSIONS_OR_DISABLE = 'Delete those sessions first, or disable the subscription.';

function inUseText(sessionCount: number, enabled: boolean): string {
  return `${sessionsUseIt(sessionCount)} ${enabled ? DELETE_SESSIONS_OR_DISABLE : DELETE_SESSIONS_FIRST}`;
}

export function DeleteSubscriptionDialog({
  name,
  sessionCount,
  enabled,
  onCancel,
  onDelete,
  onDisable,
}: DeleteSubscriptionDialogProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const handledRef = useRef(false);
  useDialogEscapeLayer(dialogRef);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    handledRef.current = false;
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else {
      dialog.setAttribute('open', '');
    }
    return () => {
      handledRef.current = true;
      if (dialog.open) {
        if (typeof dialog.close === 'function') {
          dialog.close();
        } else {
          dialog.removeAttribute('open');
        }
      }
    };
  }, []);

  const handleDismiss = (): void => {
    if (handledRef.current) {
      return;
    }
    handledRef.current = true;
    onCancel();
  };

  const runAction = (action: () => void): void => {
    handledRef.current = true;
    action();
  };

  const inUse = sessionCount > 0;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onCancel={handleDismiss}
      onClose={handleDismiss}
      className="m-auto w-full max-w-[420px] rounded-[12px] border border-line2 bg-panel p-0 text-text shadow-xl backdrop:bg-black/60"
    >
      <div className="space-y-4 p-5">
        <div className="space-y-1.5">
          <h1 id={titleId} className="m-0 text-[15px] font-semibold text-text">
            {inUse ? 'Subscription in use' : 'Delete subscription?'}
          </h1>
          <p className="m-0 text-[13px] leading-relaxed text-muted">
            {inUse ? inUseText(sessionCount, enabled) : `"${name}" will be removed. No sessions use it.`}
          </p>
        </div>
        <div className="flex items-center justify-end gap-2 pt-1">
          <button type="button" autoFocus onClick={handleDismiss} className={SECONDARY_BUTTON_CLASS}>
            Cancel
          </button>
          {!inUse && (
            <button type="button" onClick={() => runAction(onDelete)} className={DANGER_BUTTON_CLASS}>
              Delete
            </button>
          )}
          {inUse && enabled && (
            <button type="button" onClick={() => runAction(onDisable)} className={PRIMARY_BUTTON_CLASS}>
              Disable instead
            </button>
          )}
        </div>
      </div>
    </dialog>
  );
}
