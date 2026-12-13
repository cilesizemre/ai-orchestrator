import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { PANEL_KEY_STEP, type PanelSide } from '../../shared/layout.js';

export interface ResizeHandleProps {
  side: PanelSide;
  width: number;
  min: number;
  max: number;
  defaultWidth: number;
  label?: string;
  testId?: string;
  onResize: (width: number) => void;
  onCommit: (width: number) => void;
}

function clampToRange(value: number, min: number, max: number): number {
  const upper = Math.max(min, max);
  return Math.min(upper, Math.max(min, Math.round(value)));
}

export function ResizeHandle({
  side,
  width,
  min,
  max,
  defaultWidth,
  label,
  testId,
  onResize,
  onCommit,
}: ResizeHandleProps) {
  const [dragging, setDragging] = useState(false);
  const cleanupDragRef = useRef<(() => void) | null>(null);
  const onResizeRef = useRef(onResize);
  const onCommitRef = useRef(onCommit);
  onResizeRef.current = onResize;
  onCommitRef.current = onCommit;

  useEffect(() => {
    return () => {
      cleanupDragRef.current?.();
      cleanupDragRef.current = null;
    };
  }, []);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) {
      return;
    }
    event.preventDefault();
    cleanupDragRef.current?.();

    const target = event.currentTarget;
    const pointerId = event.pointerId;
    if (typeof target.setPointerCapture === 'function') {
      try {
        target.setPointerCapture(pointerId);
      } catch {
      }
    }

    const startX = event.clientX;
    const startWidth = width;
    let lastWidth = startWidth;

    const prevCursor = document.body.style.cursor;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    setDragging(true);

    const widthAt = (clientX: number): number => {
      const dx = clientX - startX;
      const delta = side === 'left' ? dx : -dx;
      return clampToRange(startWidth + delta, min, max);
    };

    const onPointerMove = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId !== pointerId) return;
      lastWidth = widthAt(moveEvent.clientX);
      onResizeRef.current(lastWidth);
    };

    const detach = (): void => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerEnd);
      window.removeEventListener('pointercancel', onPointerEnd);
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevUserSelect;
      if (typeof target.releasePointerCapture === 'function') {
        try {
          target.releasePointerCapture(pointerId);
        } catch {
        }
      }
      setDragging(false);
      cleanupDragRef.current = null;
    };

    const onPointerEnd = (endEvent: PointerEvent): void => {
      if (endEvent.pointerId !== pointerId) return;
      const finalWidth = endEvent.type === 'pointerup' ? widthAt(endEvent.clientX) : lastWidth;
      detach();
      if (finalWidth !== lastWidth) {
        onResizeRef.current(finalWidth);
      }
      if (finalWidth !== startWidth) {
        onCommitRef.current(finalWidth);
      }
    };

    cleanupDragRef.current = detach;
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerEnd);
    window.addEventListener('pointercancel', onPointerEnd);
  };

  const handleDoubleClick = (): void => {
    const next = clampToRange(defaultWidth, min, max);
    onResize(next);
    onCommit(next);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') {
      return;
    }
    event.preventDefault();
    const dx = event.key === 'ArrowRight' ? PANEL_KEY_STEP : -PANEL_KEY_STEP;
    const delta = side === 'left' ? dx : -dx;
    const next = clampToRange(width + delta, min, max);
    onResize(next);
    onCommit(next);
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-valuenow={Math.round(width)}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-label={label ?? (side === 'left' ? 'Resize sidebar' : 'Resize session panel')}
      tabIndex={0}
      data-testid={testId ?? `resize-${side}`}
      onPointerDown={handlePointerDown}
      onDoubleClick={handleDoubleClick}
      onKeyDown={handleKeyDown}
      className={`group absolute top-0 bottom-0 z-10 flex w-[6px] cursor-col-resize justify-center outline-none ${
        side === 'left' ? '-right-[3px]' : '-left-[3px]'
      }`}
    >
      <span
        className={`pointer-events-none h-full w-px ${
          dragging ? 'bg-accent' : 'bg-transparent group-hover:bg-accent group-focus-visible:bg-accent'
        }`}
      />
    </div>
  );
}
