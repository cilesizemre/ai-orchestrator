import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ResizeHandle } from '../../web/layout/ResizeHandle.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ResizeHandle', () => {
  it('renders ARIA attributes and testid for left and right sides', () => {
    const { rerender } = render(
      <ResizeHandle
        side="left"
        width={240}
        min={200}
        max={480}
        defaultWidth={240}
        onResize={vi.fn()}
        onCommit={vi.fn()}
      />,
    );

    const leftHandle = screen.getByTestId('resize-left');
    expect(leftHandle.getAttribute('role')).toBe('separator');
    expect(leftHandle.getAttribute('aria-orientation')).toBe('vertical');
    expect(leftHandle.getAttribute('aria-valuenow')).toBe('240');
    expect(leftHandle.getAttribute('aria-valuemin')).toBe('200');
    expect(leftHandle.getAttribute('aria-valuemax')).toBe('480');
    expect(leftHandle.getAttribute('aria-label')).toBe('Resize sidebar');
    expect(leftHandle.getAttribute('tabindex')).toBe('0');

    rerender(
      <ResizeHandle
        side="right"
        width={330}
        min={260}
        max={640}
        defaultWidth={330}
        onResize={vi.fn()}
        onCommit={vi.fn()}
      />,
    );

    const rightHandle = screen.getByTestId('resize-right');
    expect(rightHandle.getAttribute('role')).toBe('separator');
    expect(rightHandle.getAttribute('aria-valuenow')).toBe('330');
    expect(rightHandle.getAttribute('aria-valuemin')).toBe('260');
    expect(rightHandle.getAttribute('aria-valuemax')).toBe('640');
    expect(rightHandle.getAttribute('aria-label')).toBe('Resize session panel');
  });

  it('supports custom label and testId while keeping right-side drag behavior', () => {
    const onResize = vi.fn();
    const onCommit = vi.fn();
    render(
      <ResizeHandle
        side="right"
        width={400}
        min={280}
        max={680}
        defaultWidth={450}
        label="Resize diff panel"
        testId="resize-diff"
        onResize={onResize}
        onCommit={onCommit}
      />,
    );

    const diffHandle = screen.getByTestId('resize-diff');
    expect(diffHandle.getAttribute('aria-label')).toBe('Resize diff panel');
    expect(screen.queryByTestId('resize-right')).toBeNull();

    fireEvent.pointerDown(diffHandle, { clientX: 500, button: 0 });
    fireEvent.pointerMove(window, { clientX: 440 });
    fireEvent.pointerUp(window, { clientX: 440 });

    expect(onResize).toHaveBeenLastCalledWith(460);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(460);
  });

  it('drags left handle, clamps to min and max, and commits once on release', () => {
    const onResize = vi.fn();
    const onCommit = vi.fn();
    render(
      <ResizeHandle
        side="left"
        width={240}
        min={200}
        max={480}
        defaultWidth={240}
        onResize={onResize}
        onCommit={onCommit}
      />,
    );

    const handle = screen.getByTestId('resize-left');
    fireEvent.pointerDown(handle, { clientX: 100, button: 0 });
    fireEvent.pointerMove(window, { clientX: 150 });
    fireEvent.pointerUp(window, { clientX: 150 });

    expect(onResize).toHaveBeenLastCalledWith(290);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(290);

    onResize.mockClear();
    onCommit.mockClear();

    fireEvent.pointerDown(handle, { clientX: 100, button: 0 });
    fireEvent.pointerMove(window, { clientX: 150 });
    fireEvent.pointerUp(window, { clientX: 600 });
    expect(onResize).toHaveBeenLastCalledWith(480);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(480);

    onResize.mockClear();
    onCommit.mockClear();

    fireEvent.pointerDown(handle, { clientX: 100, button: 0 });
    fireEvent.pointerMove(window, { clientX: 90 });
    fireEvent.pointerUp(window, { clientX: -200 });
    expect(onResize).toHaveBeenLastCalledWith(200);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(200);
  });

  it('uses the release point to finish narrowing the right panel when its final move is skipped', () => {
    const onResize = vi.fn();
    const onCommit = vi.fn();
    render(
      <ResizeHandle
        side="right"
        width={330}
        min={260}
        max={640}
        defaultWidth={330}
        onResize={onResize}
        onCommit={onCommit}
      />,
    );

    const handle = screen.getByTestId('resize-right');
    fireEvent.pointerDown(handle, { clientX: 500, button: 0 });
    fireEvent.pointerMove(window, { clientX: 530 });
    fireEvent.pointerUp(window, { clientX: 550 });

    expect(onResize.mock.calls).toEqual([[300], [280]]);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(280);
  });

  it('keeps the last preview on cancellation and ignores events from another pointer', () => {
    const onResize = vi.fn();
    const onCommit = vi.fn();
    render(
      <ResizeHandle
        side="left"
        width={240}
        min={200}
        max={480}
        defaultWidth={240}
        onResize={onResize}
        onCommit={onCommit}
      />,
    );

    const handle = screen.getByTestId('resize-left');
    fireEvent.pointerDown(handle, { clientX: 100, button: 0, pointerId: 8, pointerType: 'touch' });
    fireEvent.pointerMove(window, { clientX: 120, pointerId: 8, pointerType: 'touch' });
    fireEvent.pointerMove(window, { clientX: 400, pointerId: 9, pointerType: 'touch' });
    fireEvent.pointerUp(window, { clientX: 400, pointerId: 9, pointerType: 'touch' });
    expect(onResize.mock.calls).toEqual([[260]]);
    expect(onCommit).not.toHaveBeenCalled();

    fireEvent.pointerCancel(window, { clientX: 0, pointerId: 8, pointerType: 'touch' });
    fireEvent.pointerMove(window, { clientX: 150, pointerId: 8, pointerType: 'touch' });
    fireEvent.pointerUp(window, { clientX: 150, pointerId: 8, pointerType: 'touch' });
    expect(onResize.mock.calls).toEqual([[260]]);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(260);
  });

  it('ignores non-primary button presses and does not commit when width is unchanged', () => {
    const onResize = vi.fn();
    const onCommit = vi.fn();
    render(
      <ResizeHandle
        side="left"
        width={240}
        min={200}
        max={480}
        defaultWidth={240}
        onResize={onResize}
        onCommit={onCommit}
      />,
    );

    const handle = screen.getByTestId('resize-left');
    fireEvent.pointerDown(handle, { clientX: 100, button: 2 });
    fireEvent.pointerMove(window, { clientX: 200 });
    fireEvent.pointerUp(window, { clientX: 200 });
    expect(onResize).not.toHaveBeenCalled();
    expect(onCommit).not.toHaveBeenCalled();

    fireEvent.pointerDown(handle, { clientX: 100, button: 0 });
    fireEvent.pointerUp(window, { clientX: 100 });
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('resets to default width on double-click and clamps when default exceeds max', () => {
    const onResize = vi.fn();
    const onCommit = vi.fn();
    const { rerender } = render(
      <ResizeHandle
        side="left"
        width={360}
        min={200}
        max={480}
        defaultWidth={240}
        onResize={onResize}
        onCommit={onCommit}
      />,
    );

    fireEvent.doubleClick(screen.getByTestId('resize-left'));
    expect(onResize).toHaveBeenCalledWith(240);
    expect(onCommit).toHaveBeenCalledWith(240);

    onResize.mockClear();
    onCommit.mockClear();

    rerender(
      <ResizeHandle
        side="right"
        width={280}
        min={260}
        max={300}
        defaultWidth={330}
        onResize={onResize}
        onCommit={onCommit}
      />,
    );

    fireEvent.doubleClick(screen.getByTestId('resize-right'));
    expect(onResize).toHaveBeenCalledWith(300);
    expect(onCommit).toHaveBeenCalledWith(300);
  });

  it('steps width by 16px on ArrowLeft and ArrowRight with side direction and clamps at limits', () => {
    const onResize = vi.fn();
    const onCommit = vi.fn();
    const { rerender } = render(
      <ResizeHandle
        side="left"
        width={240}
        min={200}
        max={480}
        defaultWidth={240}
        onResize={onResize}
        onCommit={onCommit}
      />,
    );

    const leftHandle = screen.getByTestId('resize-left');
    fireEvent.keyDown(leftHandle, { key: 'ArrowRight' });
    expect(onResize).toHaveBeenLastCalledWith(256);
    expect(onCommit).toHaveBeenLastCalledWith(256);

    fireEvent.keyDown(leftHandle, { key: 'ArrowLeft' });
    expect(onResize).toHaveBeenLastCalledWith(224);
    expect(onCommit).toHaveBeenLastCalledWith(224);

    onResize.mockClear();
    onCommit.mockClear();
    fireEvent.keyDown(leftHandle, { key: 'Enter' });
    fireEvent.keyDown(leftHandle, { key: 'ArrowUp' });
    expect(onResize).not.toHaveBeenCalled();
    expect(onCommit).not.toHaveBeenCalled();

    rerender(
      <ResizeHandle
        side="left"
        width={205}
        min={200}
        max={480}
        defaultWidth={240}
        onResize={onResize}
        onCommit={onCommit}
      />,
    );
    fireEvent.keyDown(leftHandle, { key: 'ArrowLeft' });
    expect(onResize).toHaveBeenLastCalledWith(200);
    expect(onCommit).toHaveBeenLastCalledWith(200);

    rerender(
      <ResizeHandle
        side="right"
        width={330}
        min={260}
        max={340}
        defaultWidth={330}
        onResize={onResize}
        onCommit={onCommit}
      />,
    );
    const rightHandle = screen.getByTestId('resize-right');
    fireEvent.keyDown(rightHandle, { key: 'ArrowLeft' });
    expect(onResize).toHaveBeenLastCalledWith(340);
    expect(onCommit).toHaveBeenLastCalledWith(340);

    fireEvent.keyDown(rightHandle, { key: 'ArrowRight' });
    expect(onResize).toHaveBeenLastCalledWith(314);
    expect(onCommit).toHaveBeenLastCalledWith(314);
  });
});
