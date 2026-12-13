import { describe, expect, it } from 'vitest';
import {
  CHAT_MIN_WIDTH,
  clampPanelWidth,
  fitPanels,
  isValidPanelWidth,
  PANEL_LIMITS,
  panelDragMax,
} from '../../shared/layout.js';

describe('clampPanelWidth', () => {
  it('rounds and clamps left and right widths to their limits', () => {
    expect(clampPanelWidth('left', 199)).toBe(200);
    expect(clampPanelWidth('left', 200)).toBe(200);
    expect(clampPanelWidth('left', 240.4)).toBe(240);
    expect(clampPanelWidth('left', 240.5)).toBe(241);
    expect(clampPanelWidth('left', 480)).toBe(480);
    expect(clampPanelWidth('left', 481)).toBe(480);

    expect(clampPanelWidth('right', 259)).toBe(260);
    expect(clampPanelWidth('right', 260)).toBe(260);
    expect(clampPanelWidth('right', 330)).toBe(330);
    expect(clampPanelWidth('right', 640)).toBe(640);
    expect(clampPanelWidth('right', 641)).toBe(640);
  });

  it('handles NaN and infinities safely', () => {
    expect(clampPanelWidth('left', Number.NaN)).toBe(PANEL_LIMITS.left.defaultWidth);
    expect(clampPanelWidth('right', Number.NaN)).toBe(PANEL_LIMITS.right.defaultWidth);
    expect(clampPanelWidth('left', Number.POSITIVE_INFINITY)).toBe(PANEL_LIMITS.left.max);
    expect(clampPanelWidth('left', Number.NEGATIVE_INFINITY)).toBe(PANEL_LIMITS.left.min);
    expect(clampPanelWidth('right', Number.POSITIVE_INFINITY)).toBe(PANEL_LIMITS.right.max);
    expect(clampPanelWidth('right', Number.NEGATIVE_INFINITY)).toBe(PANEL_LIMITS.right.min);
  });
});

describe('isValidPanelWidth', () => {
  it('validates finite numbers within side bounds and rejects invalid values', () => {
    expect(isValidPanelWidth('left', 199)).toBe(false);
    expect(isValidPanelWidth('left', 200)).toBe(true);
    expect(isValidPanelWidth('left', 480)).toBe(true);
    expect(isValidPanelWidth('left', 481)).toBe(false);

    expect(isValidPanelWidth('right', 259)).toBe(false);
    expect(isValidPanelWidth('right', 260)).toBe(true);
    expect(isValidPanelWidth('right', 640)).toBe(true);
    expect(isValidPanelWidth('right', 641)).toBe(false);

    expect(isValidPanelWidth('left', Number.NaN)).toBe(false);
    expect(isValidPanelWidth('left', Number.POSITIVE_INFINITY)).toBe(false);
    expect(isValidPanelWidth('left', Number.NEGATIVE_INFINITY)).toBe(false);
    expect(isValidPanelWidth('left', '240')).toBe(false);
    expect(isValidPanelWidth('right', '330')).toBe(false);
    expect(isValidPanelWidth('left', null)).toBe(false);
    expect(isValidPanelWidth('left', undefined)).toBe(false);
  });
});

describe('fitPanels', () => {
  it('keeps stored widths on a wide window', () => {
    expect(fitPanels({ left: 300, right: 420, rightOpen: true, windowWidth: 1400 })).toEqual({
      left: 300,
      right: 420,
      rightVisible: true,
    });
  });

  it('shrinks the right panel first before touching the left panel', () => {
    expect(fitPanels({ left: 300, right: 420, rightOpen: true, windowWidth: 1100 })).toEqual({
      left: 300,
      right: 320,
      rightVisible: true,
    });
  });

  it('shrinks the left panel after the right panel reaches its minimum', () => {
    expect(fitPanels({ left: 360, right: 420, rightOpen: true, windowWidth: 1000 })).toEqual({
      left: 260,
      right: 260,
      rightVisible: true,
    });
  });

  it('hides the right panel when leftMin + rightMin exceeds available width', () => {
    expect(fitPanels({ left: 360, right: 420, rightOpen: true, windowWidth: 939 })).toEqual({
      left: 360,
      right: 420,
      rightVisible: false,
    });

    expect(fitPanels({ left: 450, right: 420, rightOpen: true, windowWidth: 800 })).toEqual({
      left: 320,
      right: 420,
      rightVisible: false,
    });
  });

  it('limits the left panel when the right panel is closed', () => {
    expect(fitPanels({ left: 450, right: 330, rightOpen: false, windowWidth: 800 })).toEqual({
      left: 320,
      right: 330,
      rightVisible: false,
    });

    expect(fitPanels({ left: 240, right: 330, rightOpen: false, windowWidth: 680 })).toEqual({
      left: 200,
      right: 330,
      rightVisible: false,
    });
  });

  it('clamps stored out-of-range widths before fitting', () => {
    expect(fitPanels({ left: 50, right: 999, rightOpen: true, windowWidth: 1800 })).toEqual({
      left: 200,
      right: 640,
      rightVisible: true,
    });

    expect(fitPanels({ left: 900, right: 100, rightOpen: false, windowWidth: 1800 })).toEqual({
      left: 480,
      right: 260,
      rightVisible: false,
    });
  });

  it('always preserves at least CHAT_MIN_WIDTH for chat when windowWidth >= 680', () => {
    for (const windowWidth of [680, 750, 900, 939, 940, 1000, 1280, 1600]) {
      for (const rightOpen of [true, false]) {
        for (const left of [200, 320, 480]) {
          for (const right of [260, 400, 640]) {
            const fit = fitPanels({ left, right, rightOpen, windowWidth });
            const used = fit.left + (fit.rightVisible ? fit.right : 0);
            expect(windowWidth - used).toBeGreaterThanOrEqual(CHAT_MIN_WIDTH);
          }
        }
      }
    }
  });
});

describe('panelDragMax', () => {
  it('computes the maximum draggable width respecting chat min and side bounds', () => {
    expect(panelDragMax('left', 330, 1280)).toBe(470);
    expect(panelDragMax('left', 330, 1600)).toBe(480);
    expect(panelDragMax('left', 0, 1000)).toBe(480);
    expect(panelDragMax('left', 330, 800)).toBe(200);

    expect(panelDragMax('right', 240, 1280)).toBe(560);
    expect(panelDragMax('right', 240, 1600)).toBe(640);
    expect(panelDragMax('right', 480, 1000)).toBe(260);
  });
});
