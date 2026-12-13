import { describe, expect, it, vi } from 'vitest';
import { MAX_CLIPBOARD_IMAGE_BYTES, writePngToClipboard } from '../../electron/clipboard.js';

const ENCODED_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

function fakeDeps(empty = false) {
  const decodeImage = vi.fn((_buffer: Buffer) => ({ isEmpty: () => empty, toPNG: () => ENCODED_PNG }));
  const writePng = vi.fn((_png: Buffer) => Promise.resolve());
  return { decodeImage, writePng };
}

function decodedBytes(deps: ReturnType<typeof fakeDeps>): number[] {
  return [...deps.decodeImage.mock.calls[0]![0]];
}

describe('writePngToClipboard', () => {
  it('writes a Uint8Array payload to the clipboard as PNG', async () => {
    const deps = fakeDeps();

    expect(await writePngToClipboard(new Uint8Array([1, 2, 3]), deps)).toEqual({ ok: true });
    expect(decodedBytes(deps)).toEqual([1, 2, 3]);
    expect(deps.writePng).toHaveBeenCalledWith(ENCODED_PNG);
  });

  it('writes an ArrayBuffer payload to the clipboard as PNG', async () => {
    const deps = fakeDeps();

    expect(await writePngToClipboard(new Uint8Array([4, 5]).buffer, deps)).toEqual({ ok: true });
    expect(decodedBytes(deps)).toEqual([4, 5]);
    expect(deps.writePng).toHaveBeenCalledWith(ENCODED_PNG);
  });

  it('reads only the viewed bytes of a Uint8Array', async () => {
    const deps = fakeDeps();
    const view = new Uint8Array([9, 1, 2, 9]).subarray(1, 3);

    await writePngToClipboard(view, deps);

    expect(decodedBytes(deps)).toEqual([1, 2]);
  });

  it('rejects payloads that are not binary data', async () => {
    const deps = fakeDeps();

    for (const payload of ['not an image', null, undefined, [1, 2, 3], { length: 3 }]) {
      expect(await writePngToClipboard(payload, deps)).toEqual({ ok: false, error: 'Invalid image data' });
    }
    expect(deps.decodeImage).not.toHaveBeenCalled();
  });

  it('rejects empty payloads', async () => {
    const deps = fakeDeps();

    expect(await writePngToClipboard(new Uint8Array(0), deps)).toEqual({
      ok: false,
      error: 'Image data is empty',
    });
    expect(deps.writePng).not.toHaveBeenCalled();
  });

  it('rejects payloads above the size cap', async () => {
    const deps = fakeDeps();

    expect(await writePngToClipboard(new Uint8Array(MAX_CLIPBOARD_IMAGE_BYTES + 1), deps)).toEqual({
      ok: false,
      error: 'Image is too large to copy',
    });
    expect(deps.decodeImage).not.toHaveBeenCalled();
  });

  it('rejects data that does not decode to an image', async () => {
    const deps = fakeDeps(true);

    expect(await writePngToClipboard(new Uint8Array([9]), deps)).toEqual({
      ok: false,
      error: 'Could not read image',
    });
    expect(deps.writePng).not.toHaveBeenCalled();
  });

  it('returns the error when decoding throws', async () => {
    const deps = fakeDeps();
    deps.decodeImage.mockImplementation(() => {
      throw new Error('decoder crashed');
    });

    expect(await writePngToClipboard(new Uint8Array([1]), deps)).toEqual({ ok: false, error: 'decoder crashed' });
  });

  it('returns the error when writing rejects', async () => {
    const deps = fakeDeps();
    deps.writePng.mockRejectedValue(new Error('clipboard busy'));

    expect(await writePngToClipboard(new Uint8Array([1]), deps)).toEqual({ ok: false, error: 'clipboard busy' });
  });
});
