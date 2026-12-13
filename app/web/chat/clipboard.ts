export async function copyText(text: string): Promise<void> {
  if (!navigator.clipboard?.writeText) {
    throw new Error('Clipboard is not available');
  }
  await navigator.clipboard.writeText(text);
}

async function waitForImage(img: HTMLImageElement): Promise<void> {
  if (typeof img.decode === 'function') {
    await img.decode();
    return;
  }
  if (img.complete && img.naturalWidth > 0) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    img.addEventListener('load', () => resolve(), { once: true });
    img.addEventListener('error', () => reject(new Error('Image failed to load')), { once: true });
  });
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) {
        resolve(blob);
      } else {
        reject(new Error('Could not convert image to PNG'));
      }
    }, 'image/png');
  });
}

export async function imageToPngBlob(img: HTMLImageElement): Promise<Blob> {
  await waitForImage(img);
  if (img.naturalWidth === 0 || img.naturalHeight === 0) {
    throw new Error('Image has no size');
  }
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const context = canvas.getContext('2d');
  if (!context) {
    throw new Error('Canvas is not available');
  }
  context.drawImage(img, 0, 0);
  return canvasToPngBlob(canvas);
}

async function writePngBlob(blob: Blob): Promise<void> {
  const copyImage = window.aiOrchestrator?.copyImage;
  if (copyImage) {
    const result = await copyImage(new Uint8Array(await blob.arrayBuffer()));
    if (!result.ok) {
      throw new Error(result.error || 'Failed to copy image');
    }
    return;
  }
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
    throw new Error('Clipboard is not available');
  }
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
}

export async function copyImageElement(img: HTMLImageElement | null): Promise<void> {
  if (!img) {
    throw new Error('Image is not ready');
  }
  await writePngBlob(await imageToPngBlob(img));
}
