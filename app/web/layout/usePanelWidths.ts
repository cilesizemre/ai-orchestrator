import { useCallback, useEffect, useRef, useState } from 'react';
import {
  clampPanelWidth,
  fitPanels,
  PANEL_LIMITS,
  panelDragMax,
  type PanelFit,
  type PanelSide,
} from '../../shared/layout.js';
import { useAppStore } from '../state/store.js';

const PERSIST_DEBOUNCE_MS = 300;

export interface PanelWidthsResult {
  fit: PanelFit;
  leftMax: number;
  rightMax: number;
  resize: (side: PanelSide, width: number) => void;
  commit: (side: PanelSide, width: number) => void;
}

export function usePanelWidths(rightOpen: boolean): PanelWidthsResult {
  const settings = useAppStore((state) => state.settings);
  const updateSettings = useAppStore((state) => state.updateSettings);

  const [windowWidth, setWindowWidth] = useState<number>(() => window.innerWidth);
  const [draft, setDraft] = useState<Partial<Record<PanelSide, number>>>({});
  const timersRef = useRef<Partial<Record<PanelSide, ReturnType<typeof setTimeout>>>>({});
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const onResize = (): void => {
      setWindowWidth(window.innerWidth);
    };
    window.addEventListener('resize', onResize);
    return () => {
      mountedRef.current = false;
      window.removeEventListener('resize', onResize);
      for (const side of ['left', 'right'] as const) {
        const timer = timersRef.current[side];
        if (timer !== undefined) {
          clearTimeout(timer);
          delete timersRef.current[side];
        }
      }
    };
  }, []);

  const resize = useCallback((side: PanelSide, width: number): void => {
    const clamped = clampPanelWidth(side, width);
    setDraft((prev) => ({ ...prev, [side]: clamped }));
  }, []);

  const commit = useCallback(
    (side: PanelSide, width: number): void => {
      const clamped = clampPanelWidth(side, width);
      setDraft((prev) => ({ ...prev, [side]: clamped }));

      const existing = timersRef.current[side];
      if (existing !== undefined) {
        clearTimeout(existing);
      }

      timersRef.current[side] = setTimeout(() => {
        delete timersRef.current[side];
        const patch = side === 'left' ? { leftPanelWidth: clamped } : { rightPanelWidth: clamped };
        void updateSettings(patch).finally(() => {
          if (!mountedRef.current) {
            return;
          }
          setDraft((prev) => (prev[side] === clamped ? { ...prev, [side]: undefined } : prev));
        });
      }, PERSIST_DEBOUNCE_MS);
    },
    [updateSettings],
  );

  const storedLeft = draft.left ?? settings?.leftPanelWidth ?? PANEL_LIMITS.left.defaultWidth;
  const storedRight = draft.right ?? settings?.rightPanelWidth ?? PANEL_LIMITS.right.defaultWidth;

  const fit = fitPanels({
    left: storedLeft,
    right: storedRight,
    rightOpen,
    windowWidth,
  });

  const leftMax = panelDragMax('left', fit.rightVisible ? fit.right : 0, windowWidth);
  const rightMax = panelDragMax('right', fit.left, windowWidth);

  return {
    fit,
    leftMax,
    rightMax,
    resize,
    commit,
  };
}
