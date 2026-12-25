import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyImageElement } from '../../web/chat/clipboard.js';
import { ImageLightbox } from '../../web/chat/ImageLightbox.js';
import { TEST_AUTH_TOKEN } from './authTokenSetup.js';

vi.mock('../../web/chat/clipboard.js', () => ({
  copyImageElement: vi.fn(),
  copyText: vi.fn(),
}));

const copyImageMock = vi.mocked(copyImageElement);
const IMAGE = { src: '/api/sessions/s1/attachments/shot.png', name: 'shot.png' };

function renderLightbox(onClose = vi.fn()) {
  render(<ImageLightbox image={IMAGE} onClose={onClose} />);
  return { onClose, lightbox: screen.getByTestId('image-lightbox') };
}

function selectText(text: string): void {
  vi.spyOn(window, 'getSelection').mockReturnValue({ toString: () => text } as Selection);
}

beforeEach(() => {
  copyImageMock.mockReset();
  copyImageMock.mockResolvedValue(undefined);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    new Response(new Blob(['png'], { type: 'image/png' }), { status: 200 }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('ImageLightbox', () => {
  it('renders the image with Copy and Close buttons', async () => {
    renderLightbox();

    expect(screen.getByRole('dialog', { name: 'shot.png' })).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByRole('img', { name: 'shot.png' }).getAttribute('src')).toMatch(/^blob:/);
    });
    expect(globalThis.fetch).toHaveBeenCalledWith(IMAGE.src, expect.objectContaining({
      headers: { Authorization: `Bearer ${TEST_AUTH_TOKEN}` },
    }));
    expect(screen.getByTestId('lightbox-copy').textContent).toBe('Copy');
    expect(screen.getByRole('button', { name: 'Copy image' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Close preview' })).toBeTruthy();
  });

  it('copies the opened image when Copy is clicked', async () => {
    renderLightbox();

    fireEvent.click(screen.getByTestId('lightbox-copy'));

    expect(await screen.findByText('Copied')).toBeTruthy();
    expect(copyImageMock).toHaveBeenCalledTimes(1);
    expect(copyImageMock.mock.calls[0]![0]).toBe(screen.getByRole('img', { name: 'shot.png' }));
  });

  it('copies the image on Meta+C when no text is selected', async () => {
    renderLightbox();

    const notPrevented = fireEvent.keyDown(window, { key: 'c', metaKey: true });

    expect(notPrevented).toBe(false);
    expect(await screen.findByText('Copied')).toBeTruthy();
    expect(copyImageMock).toHaveBeenCalledTimes(1);
  });

  it('copies the image on Ctrl+C when no text is selected', async () => {
    renderLightbox();

    fireEvent.keyDown(window, { key: 'C', ctrlKey: true });

    expect(await screen.findByText('Copied')).toBeTruthy();
    expect(copyImageMock).toHaveBeenCalledTimes(1);
  });

  it('copies the image on a native copy event when no text is selected', async () => {
    renderLightbox();

    const notPrevented = fireEvent.copy(document);

    expect(notPrevented).toBe(false);
    expect(await screen.findByText('Copied')).toBeTruthy();
    expect(copyImageMock).toHaveBeenCalledTimes(1);
  });

  it('leaves copying to the browser when text is selected', () => {
    selectText('shot.png');
    renderLightbox();

    const keyNotPrevented = fireEvent.keyDown(window, { key: 'c', metaKey: true });
    const copyNotPrevented = fireEvent.copy(document);

    expect(keyNotPrevented).toBe(true);
    expect(copyNotPrevented).toBe(true);
    expect(copyImageMock).not.toHaveBeenCalled();
  });

  it('ignores a plain c key press', () => {
    renderLightbox();

    fireEvent.keyDown(window, { key: 'c' });

    expect(copyImageMock).not.toHaveBeenCalled();
  });

  it('copies once when the shortcut and the copy event arrive together', async () => {
    renderLightbox();

    fireEvent.keyDown(window, { key: 'c', metaKey: true });
    fireEvent.copy(document);

    expect(await screen.findByText('Copied')).toBeTruthy();
    expect(copyImageMock).toHaveBeenCalledTimes(1);
  });

  it('shows Copy failed when copying rejects', async () => {
    copyImageMock.mockRejectedValue(new Error('denied'));
    renderLightbox();

    fireEvent.click(screen.getByTestId('lightbox-copy'));

    expect(await screen.findByText('Copy failed')).toBeTruthy();
  });

  it('returns to Copy after the feedback delay', async () => {
    vi.useFakeTimers();
    renderLightbox();

    fireEvent.click(screen.getByTestId('lightbox-copy'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByTestId('lightbox-copy').textContent).toBe('Copied');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(screen.getByTestId('lightbox-copy').textContent).toBe('Copy');
  });

  it('closes on Escape', () => {
    const { onClose } = renderLightbox();

    fireEvent.keyDown(window, { key: 'Escape' });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on backdrop click but not on content click', () => {
    const { onClose, lightbox } = renderLightbox();

    fireEvent.click(screen.getByRole('img', { name: 'shot.png' }));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(lightbox);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
