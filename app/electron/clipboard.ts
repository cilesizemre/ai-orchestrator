export const MAX_CLIPBOARD_IMAGE_BYTES = 50 * 1024 * 1024;

export interface DecodedImage {
  isEmpty(): boolean;
  toPNG(): Buffer;
}

export interface ClipboardImageDeps {
  decodeImage(buffer: Buffer): DecodedImage;
  writePng(png: Buffer): Promise<void>;
}

export interface ClipboardWriteResult {
  ok: boolean;
  error?: string;
}

function toBuffer(payload: unknown): Buffer | null {
  if (payload instanceof Uint8Array) {
    return Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  }
  if (payload instanceof ArrayBuffer) {
    return Buffer.from(payload);
  }
  return null;
}

function validateImageBytes(payload: unknown): { buffer: Buffer } | { error: string } {
  const buffer = toBuffer(payload);
  if (!buffer) {
    return { error: 'Invalid image data' };
  }
  if (buffer.byteLength === 0) {
    return { error: 'Image data is empty' };
  }
  if (buffer.byteLength > MAX_CLIPBOARD_IMAGE_BYTES) {
    return { error: 'Image is too large to copy' };
  }
  return { buffer };
}

export async function writePngToClipboard(
  payload: unknown,
  deps: ClipboardImageDeps,
): Promise<ClipboardWriteResult> {
  const validated = validateImageBytes(payload);
  if ('error' in validated) {
    return { ok: false, error: validated.error };
  }
  try {
    const image = deps.decodeImage(validated.buffer);
    if (image.isEmpty()) {
      return { ok: false, error: 'Could not read image' };
    }
    await deps.writePng(image.toPNG());
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Failed to copy image' };
  }
}
