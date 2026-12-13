import type { ReactNode } from 'react';
import type { PanelSide } from '../../shared/layout.js';
import { ResizeHandle } from './ResizeHandle.js';

export interface ResizablePanelProps {
  side: PanelSide;
  width: number;
  min: number;
  max: number;
  defaultWidth: number;
  onResize: (width: number) => void;
  onCommit: (width: number) => void;
  children: ReactNode;
}

export function ResizablePanel({
  side,
  width,
  min,
  max,
  defaultWidth,
  onResize,
  onCommit,
  children,
}: ResizablePanelProps) {
  return (
    <div className="relative flex shrink-0" style={{ width }}>
      {children}
      <ResizeHandle
        side={side}
        width={width}
        min={min}
        max={max}
        defaultWidth={defaultWidth}
        onResize={onResize}
        onCommit={onCommit}
      />
    </div>
  );
}
