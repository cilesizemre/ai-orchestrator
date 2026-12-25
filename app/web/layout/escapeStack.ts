import { useEffect, useRef, type RefObject } from 'react';

type EscapeHandler = (event: KeyboardEvent) => void;

interface EscapeLayer {
  handle: EscapeHandler;
  base: boolean;
}

const layers: EscapeLayer[] = [];

function topLayer(): EscapeLayer | undefined {
  for (let index = layers.length - 1; index >= 0; index -= 1) {
    const layer = layers[index]!;
    if (!layer.base) return layer;
  }
  return layers.at(-1);
}

function handleWindowKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.repeat) return;
  const layer = topLayer();
  if (!layer) return;
  event.preventDefault();
  layer.handle(event);
}

export function pushEscapeLayer(handle: EscapeHandler, base = false): () => void {
  const layer: EscapeLayer = { handle, base };
  if (layers.length === 0) window.addEventListener('keydown', handleWindowKeyDown);
  layers.push(layer);
  return () => {
    const index = layers.indexOf(layer);
    if (index >= 0) layers.splice(index, 1);
    if (layers.length === 0) window.removeEventListener('keydown', handleWindowKeyDown);
  };
}

export interface EscapeLayerOptions {
  enabled?: boolean;
  base?: boolean;
}

export function useEscapeLayer(onEscape: EscapeHandler, { enabled = true, base = false }: EscapeLayerOptions = {}): void {
  const handler = useRef(onEscape);
  useEffect(() => {
    handler.current = onEscape;
  });
  useEffect(() => {
    if (!enabled) return;
    return pushEscapeLayer((event) => handler.current(event), base);
  }, [enabled, base]);
}

export function useDialogEscapeLayer(dialogRef: RefObject<HTMLDialogElement | null>): void {
  useEscapeLayer(() => {
    dialogRef.current?.dispatchEvent(new Event('cancel', { cancelable: true }));
  });
}
