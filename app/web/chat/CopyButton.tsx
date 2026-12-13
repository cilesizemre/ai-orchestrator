import { useCallback, useEffect, useRef, useState } from 'react';

export type CopyStatus = 'idle' | 'copied' | 'failed';

export const COPY_FEEDBACK_MS = 1500;

export function copyStatusLabel(status: CopyStatus, idleLabel = 'Copy'): string {
  if (status === 'copied') {
    return 'Copied';
  }
  if (status === 'failed') {
    return 'Copy failed';
  }
  return idleLabel;
}

export interface CopyFeedback {
  status: CopyStatus;
  run: (copy: () => Promise<void>) => void;
}

export function useCopyFeedback(): CopyFeedback {
  const [status, setStatus] = useState<CopyStatus>('idle');
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRef = useRef(false);
  const mountedRef = useRef(false);

  const clearTimer = useCallback((): void => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimer();
    };
  }, [clearTimer]);

  const showStatus = useCallback(
    (next: CopyStatus): void => {
      if (!mountedRef.current) {
        return;
      }
      clearTimer();
      setStatus(next);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setStatus('idle');
      }, COPY_FEEDBACK_MS);
    },
    [clearTimer],
  );

  const run = useCallback(
    (copy: () => Promise<void>): void => {
      if (pendingRef.current) {
        return;
      }
      pendingRef.current = true;
      Promise.resolve()
        .then(copy)
        .then(
          () => showStatus('copied'),
          () => showStatus('failed'),
        )
        .finally(() => {
          pendingRef.current = false;
        });
    },
    [showStatus],
  );

  return { status, run };
}

export interface CopyButtonProps {
  onCopy: () => Promise<void>;
  ariaLabel: string;
  label?: string;
  className?: string;
  testId?: string;
}

export function CopyButton({ onCopy, ariaLabel, label = 'Copy', className = '', testId }: CopyButtonProps) {
  const { status, run } = useCopyFeedback();
  return (
    <button
      type="button"
      data-testid={testId}
      aria-label={ariaLabel}
      onClick={() => run(onCopy)}
      className={`select-none ${className}`}
    >
      {copyStatusLabel(status, label)}
    </button>
  );
}
