import { useCallback, useEffect, useRef } from 'react';
import { useEscapeLayer } from '../layout/escapeStack.js';
import { AuthorizedImage } from './AuthorizedImage.js';
import { copyImageElement } from './clipboard.js';
import { copyStatusLabel, useCopyFeedback } from './CopyButton.js';

export interface ImageLightboxProps {
  image: { src: string; name: string };
  onClose: () => void;
}

function isCopyShortcut(event: KeyboardEvent): boolean {
  return (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'c';
}

function hasTextSelection(): boolean {
  return (window.getSelection()?.toString() ?? '').length > 0;
}

export function ImageLightbox({ image, onClose }: ImageLightboxProps) {
  const imgRef = useRef<HTMLImageElement | null>(null);
  const { status, run } = useCopyFeedback();

  const copyImage = useCallback((): void => {
    run(() => copyImageElement(imgRef.current));
  }, [run]);

  useEscapeLayer(onClose);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (isCopyShortcut(event) && !hasTextSelection()) {
        event.preventDefault();
        copyImage();
      }
    };
    const onCopy = (event: ClipboardEvent): void => {
      if (hasTextSelection()) {
        return;
      }
      event.preventDefault();
      copyImage();
    };
    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('copy', onCopy);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('copy', onCopy);
    };
  }, [onClose, copyImage]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={image.name}
      data-testid="image-lightbox"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-full max-w-full flex-col items-end gap-2 rounded-[12px] border border-line2 bg-panel p-3"
      >
        <div className="flex w-full items-center justify-between gap-4">
          <span className="truncate text-[13px] font-medium text-text">{image.name}</span>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              data-testid="lightbox-copy"
              aria-label="Copy image"
              onClick={copyImage}
              className="select-none rounded-[6px] border border-line2 bg-panel2 px-2 py-0.5 text-[12px] text-muted hover:text-text"
            >
              {copyStatusLabel(status)}
            </button>
            <button
              type="button"
              aria-label="Close preview"
              onClick={onClose}
              className="rounded-[6px] border border-line2 bg-panel2 px-2 py-0.5 text-[12px] text-muted hover:text-text"
            >
              Close
            </button>
          </div>
        </div>
        <AuthorizedImage
          ref={imgRef}
          src={image.src}
          alt={image.name}
          className="max-h-[80vh] max-w-[85vw] rounded-[8px] object-contain"
        />
      </div>
    </div>
  );
}
