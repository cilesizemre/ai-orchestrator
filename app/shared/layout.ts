export type PanelSide = 'left' | 'right';

export const PANEL_LIMITS: Record<PanelSide, { min: number; max: number; defaultWidth: number }> = {
  left: { min: 200, max: 480, defaultWidth: 240 },
  right: { min: 260, max: 640, defaultWidth: 330 },
};

export const CHAT_MIN_WIDTH = 480;
export const PANEL_KEY_STEP = 16;

export function clampPanelWidth(side: PanelSide, width: number): number {
  const { min, max, defaultWidth } = PANEL_LIMITS[side];
  if (Number.isNaN(width)) {
    return defaultWidth;
  }
  return Math.min(max, Math.max(min, Math.round(width)));
}

export function isValidPanelWidth(side: PanelSide, value: unknown): value is number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return false;
  }
  const { min, max } = PANEL_LIMITS[side];
  return value >= min && value <= max;
}

export interface PanelFit {
  left: number;
  right: number;
  rightVisible: boolean;
}

export function fitPanels(input: {
  left: number;
  right: number;
  rightOpen: boolean;
  windowWidth: number;
}): PanelFit {
  const left = clampPanelWidth('left', input.left);
  const right = clampPanelWidth('right', input.right);
  const leftMin = PANEL_LIMITS.left.min;
  const rightMin = PANEL_LIMITS.right.min;
  const available = input.windowWidth - CHAT_MIN_WIDTH;

  if (!input.rightOpen || leftMin + rightMin > available) {
    return {
      left: Math.min(left, Math.max(leftMin, available)),
      right,
      rightVisible: false,
    };
  }

  if (left + right <= available) {
    return {
      left,
      right,
      rightVisible: true,
    };
  }

  const fittedRight = Math.max(rightMin, available - left);
  const fittedLeft = Math.min(left, available - fittedRight);
  return {
    left: fittedLeft,
    right: fittedRight,
    rightVisible: true,
  };
}

export function panelDragMax(side: PanelSide, otherVisibleWidth: number, windowWidth: number): number {
  const { min, max } = PANEL_LIMITS[side];
  const available = windowWidth - CHAT_MIN_WIDTH - otherVisibleWidth;
  if (Number.isNaN(available)) {
    return min;
  }
  return Math.min(max, Math.max(min, Math.floor(available)));
}
