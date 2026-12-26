import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startServer } from '../../server/index.js';
import {
  buildPromptBlocks,
  MAX_IMAGE_BYTES,
  MAX_TEXT_BYTES,
  prepareAttachments,
  readImageDimensions,
  removeCheckoutAttachments,
  sanitizePromptMessage,
} from '../../server/sessions/attachments.js';
import { SessionStore } from '../../server/sessions/sessionStore.js';
import { MAX_ATTACHMENT_BYTES } from '../../shared/attachmentLimits.js';
import { buildTimeline } from '../../web/chat/timeline.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makePng(width: number, height: number): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rowSize = 1 + width * 3;
  const raw = Buffer.alloc(rowSize * height, 0);
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([signature, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, shell: false });
  fs.writeFileSync(path.join(dir, 'README.md'), '# test\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, shell: false });
  execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'],
    { cwd: dir, shell: false },
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('prepareAttachments', () => {
  const getPath = async (): Promise<string> => process.env.PATH ?? '';

  it('builds image blocks, rejects unsupported image types, and saves hashed files', async () => {
    const root = makeTempDir('attach-img-');
    const checkout = path.join(root, 'repo');
    const attachDir = path.join(root, 'attachments');
    fs.mkdirSync(checkout, { recursive: true });
    initGitRepo(checkout);

    const png = makePng(16, 12);
    const res = await prepareAttachments({
      sessionId: 'sess-1',
      checkoutPath: checkout,
      attachmentsDir: attachDir,
      getPath,
      attachments: [
        {
          name: 'shot.png',
          mimeType: 'image/png',
          size: png.length,
          dataBase64: png.toString('base64'),
        },
      ],
    });

    expect(res.blocks).toEqual([
      {
        type: 'image',
        mimeType: 'image/png',
        data: png.toString('base64'),
      },
    ]);
    expect(res.refs).toHaveLength(1);
    expect(res.refs[0]?.kind).toBe('image');
    expect(fs.existsSync(path.join(attachDir, res.refs[0]!.storedName))).toBe(true);

    await expect(
      prepareAttachments({
        sessionId: 'sess-1',
        checkoutPath: checkout,
        attachmentsDir: attachDir,
        getPath,
        attachments: [
          {
            name: 'vector.svg',
            mimeType: 'image/svg+xml',
            size: 12,
            dataBase64: Buffer.from('<svg></svg>').toString('base64'),
          },
        ],
      }),
    ).rejects.toThrow(/Unsupported image type/);
  });

  it('downscales images over 2000 px using sips and enforces the 5 MB limit', async () => {
    const root = makeTempDir('attach-downscale-');
    const checkout = path.join(root, 'repo');
    const attachDir = path.join(root, 'attachments');
    fs.mkdirSync(checkout, { recursive: true });

    const bigPng = makePng(2400, 1200);
    const res = await prepareAttachments({
      sessionId: 'sess-1',
      checkoutPath: checkout,
      attachmentsDir: attachDir,
      getPath,
      attachments: [
        {
          name: 'wide.png',
          mimeType: 'image/png',
          size: bigPng.length,
          dataBase64: bigPng.toString('base64'),
        },
      ],
    });

    expect(res.blocks).toHaveLength(1);
    const block = res.blocks[0];
    expect(block?.type).toBe('image');
    if (block?.type === 'image') {
      const outBuf = Buffer.from(block.data, 'base64');
      const dims = readImageDimensions(outBuf, block.mimeType);
      expect(dims).not.toBeNull();
      expect(Math.max(dims!.width, dims!.height)).toBeLessThanOrEqual(2000);
      expect(outBuf.length).toBeLessThanOrEqual(MAX_IMAGE_BYTES);
    }

    const tooBig = Buffer.alloc(MAX_IMAGE_BYTES + 10, 1);
    const overLimitPng = Buffer.concat([makePng(10, 10), tooBig]);
    await expect(
      prepareAttachments({
        sessionId: 'sess-1',
        checkoutPath: checkout,
        attachmentsDir: attachDir,
        getPath,
        downscaleImage: async () => ({ data: tooBig, mimeType: 'image/png' }),
        attachments: [
          {
            name: 'huge.png',
            mimeType: 'image/png',
            size: overLimitPng.length,
            dataBase64: overLimitPng.toString('base64'),
          },
        ],
      }),
    ).rejects.toThrow(/5 MB limit/);
  });

  it('embeds small text files as resource blocks and links binary or large files inside and outside checkout', async () => {
    const root = makeTempDir('attach-files-');
    const checkout = path.join(root, 'repo');
    const attachDir = path.join(root, 'attachments');
    const outsideDir = path.join(root, 'outside');
    fs.mkdirSync(checkout, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    initGitRepo(checkout);

    const smallTs = path.join(checkout, 'hello.ts');
    fs.writeFileSync(smallTs, 'export const hello = "world";\n', 'utf8');

    const insideBin = path.join(checkout, 'asset.bin');
    fs.writeFileSync(insideBin, Buffer.from([0x00, 0x01, 0x02, 0x03]));

    const outsideLarge = path.join(outsideDir, 'large.txt');
    fs.writeFileSync(outsideLarge, 'a'.repeat(MAX_TEXT_BYTES + 50), 'utf8');

    const res = await prepareAttachments({
      sessionId: 'sess-files',
      checkoutPath: checkout,
      attachmentsDir: attachDir,
      getPath,
      attachments: [
        { name: 'hello.ts', mimeType: 'text/typescript', size: 28, path: smallTs },
        { name: 'asset.bin', mimeType: 'application/octet-stream', size: 4, path: insideBin },
        { name: 'large.txt', mimeType: 'text/plain', size: MAX_TEXT_BYTES + 50, path: outsideLarge },
      ],
    });

    expect(res.blocks).toHaveLength(3);
    expect(res.blocks[0]).toEqual({
      type: 'resource',
      resource: {
        uri: pathToFileURL(smallTs).href,
        mimeType: 'text/typescript',
        text: 'export const hello = "world";\n',
      },
    });
    expect(res.blocks[1]).toEqual({
      type: 'resource_link',
      name: 'asset.bin',
      uri: pathToFileURL(fs.realpathSync(insideBin)).href,
      mimeType: 'application/octet-stream',
      size: 4,
    });

    const expectedCopied = path.join(checkout, '.ai-attachments', 'sess-files', 'large.txt');
    expect(fs.existsSync(expectedCopied)).toBe(true);
    expect(res.blocks[2]).toEqual({
      type: 'resource_link',
      name: 'large.txt',
      uri: pathToFileURL(expectedCopied).href,
      mimeType: 'text/plain',
      size: MAX_TEXT_BYTES + 50,
    });
    expect(res.refs[1]?.copiedToCheckout).toBeUndefined();
    expect(res.refs[2]?.copiedToCheckout).toBe(path.join('.ai-attachments', 'sess-files', 'large.txt'));

    const excludeText = fs.readFileSync(path.join(checkout, '.git', 'info', 'exclude'), 'utf8');
    expect(excludeText).toContain('.ai-attachments/');
  });

  it('copies file attachments inside a plain non-Git folder without creating a .git directory', async () => {
    const root = makeTempDir('attach-plain-');
    const checkout = path.join(root, 'plain-checkout');
    const attachDir = path.join(root, 'attachments');
    fs.mkdirSync(checkout, { recursive: true });
    const binary = path.join(root, 'data.bin');
    fs.writeFileSync(binary, Buffer.from([0x00, 0xff, 0x01, 0xfe]));

    const res = await prepareAttachments({
      sessionId: 'sess-plain',
      checkoutPath: checkout,
      attachmentsDir: attachDir,
      getPath,
      attachments: [{ name: 'data.bin', mimeType: 'application/octet-stream', size: 4, path: binary }],
    });

    expect(res.refs[0]?.copiedToCheckout).toBe(path.join('.ai-attachments', 'sess-plain', 'data.bin'));
    expect(fs.existsSync(path.join(checkout, '.ai-attachments', 'sess-plain', 'data.bin'))).toBe(true);
    expect(fs.existsSync(path.join(checkout, '.git'))).toBe(false);
  });

  it('refuses a path attachment over 50 MB before reading any of it', async () => {
    const root = makeTempDir('attach-huge-');
    const checkout = path.join(root, 'repo');
    const attachDir = path.join(root, 'attachments');
    fs.mkdirSync(checkout, { recursive: true });
    const huge = path.join(root, 'disk.img');
    fs.closeSync(fs.openSync(huge, 'w'));
    fs.truncateSync(huge, 1024 * 1024 * 1024);
    fs.chmodSync(huge, 0o000);

    try {
      await expect(
        prepareAttachments({
          sessionId: 'sess-huge',
          checkoutPath: checkout,
          attachmentsDir: attachDir,
          getPath,
          attachments: [{ name: 'disk.img', mimeType: 'application/octet-stream', size: 10, path: huge }],
        }),
      ).rejects.toThrow('Attachment "disk.img" is 1024.0 MB. Files over 50.0 MB cannot be attached.');
      expect(fs.readdirSync(attachDir)).toEqual([]);
      expect(fs.existsSync(path.join(checkout, '.ai-attachments'))).toBe(false);
    } finally {
      fs.chmodSync(huge, 0o600);
    }
  });

  it('hashes and copies a path attachment at the size limit without loading it as text', async () => {
    const root = makeTempDir('attach-limit-');
    const checkout = path.join(root, 'repo');
    const attachDir = path.join(root, 'attachments');
    fs.mkdirSync(checkout, { recursive: true });
    initGitRepo(checkout);
    const atLimit = path.join(root, 'limit.bin');
    fs.writeFileSync(atLimit, Buffer.alloc(MAX_ATTACHMENT_BYTES, 7));
    const readFile = vi.spyOn(fs.promises, 'readFile');

    const res = await prepareAttachments({
      sessionId: 'sess-limit',
      checkoutPath: checkout,
      attachmentsDir: attachDir,
      getPath,
      attachments: [{ name: 'limit.bin', mimeType: 'application/octet-stream', size: 1, path: atLimit }],
    });

    expect(readFile.mock.calls.some(([target]) => String(target) === atLimit)).toBe(false);
    const ref = res.refs[0]!;
    expect(ref.size).toBe(MAX_ATTACHMENT_BYTES);
    const stored = fs.readFileSync(path.join(attachDir, ref.storedName));
    expect(ref.storedName.slice(0, 64)).toBe(crypto.createHash('sha256').update(stored).digest('hex'));
    expect(fs.statSync(path.join(checkout, '.ai-attachments', 'sess-limit', 'limit.bin')).size).toBe(MAX_ATTACHMENT_BYTES);
  });

  it('refuses uploaded data over 50 MB', async () => {
    const root = makeTempDir('attach-data-huge-');
    const checkout = path.join(root, 'repo');
    const attachDir = path.join(root, 'attachments');
    fs.mkdirSync(checkout, { recursive: true });
    const dataBase64 = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 7).toString('base64');

    await expect(
      prepareAttachments({
        sessionId: 'sess-data-huge',
        checkoutPath: checkout,
        attachmentsDir: attachDir,
        getPath,
        attachments: [{ name: 'upload.bin', mimeType: 'application/octet-stream', size: 1, dataBase64 }],
      }),
    ).rejects.toThrow('Attachment "upload.bin" is 50.0 MB. Files over 50.0 MB cannot be attached.');
    expect(fs.readdirSync(attachDir)).toEqual([]);
    expect(fs.existsSync(path.join(checkout, '.ai-attachments'))).toBe(false);
  });

  it('orders prompt blocks text first, strips base64 from logged events, and replays thumbnails in timeline', () => {
    const blocks = buildPromptBlocks('Look at this', [
      { type: 'image', mimeType: 'image/png', data: 'QUJD' },
    ]);
    expect(blocks[0]).toEqual({ type: 'text', text: 'Look at this' });
    expect(blocks[1]).toEqual({ type: 'image', mimeType: 'image/png', data: 'QUJD' });

    const refs = [
      {
        id: 'att-1',
        name: 'shot.png',
        mimeType: 'image/png',
        size: 3,
        kind: 'image' as const,
        storedName: `${'a'.repeat(64)}.png`,
      },
    ];
    const sanitized = sanitizePromptMessage(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: 'acp-1', prompt: blocks },
      },
      refs,
    );

    expect(JSON.stringify(sanitized)).not.toContain('QUJD');
    const timeline = buildTimeline([
      { seq: 1, at: '2026-11-27T00:00:00.000Z', dir: 'out', kind: 'session/prompt', payload: sanitized },
    ]);
    expect(timeline).toEqual([
      {
        kind: 'user',
        text: 'Look at this',
        at: '2026-11-27T00:00:00.000Z',
        attachments: refs,
      },
    ]);
  });

  it('serves stored attachments behind auth token and rejects invalid paths', async () => {
    const dataDir = makeTempDir('attach-http-');
    const store = await SessionStore.open(dataDir);
    const sessionId = 'sess-http-1';
    await store.put({
      id: sessionId,
      title: 'Test',
      repo: '/tmp/repo',
      checkout: { kind: 'current', path: '/tmp/repo', branch: 'main' },
      team: {
        coordinator: { backend: 'agy', model: 'neon', effort: 'high', mode: 'auto' },
        implementers: [],
      },
      mode: 'auto',
      acpSessionId: 'acp-1',
      status: 'idle',
      createdAt: '2026-11-27T00:00:00.000Z',
      updatedAt: '2026-11-27T00:00:00.000Z',
      doneAt: null,
    });

    const png = makePng(4, 4);
    const storedName = `${'b'.repeat(64)}.png`;
    fs.mkdirSync(store.attachmentsDir(sessionId), { recursive: true });
    fs.writeFileSync(path.join(store.attachmentsDir(sessionId), storedName), png);

    const server = await startServer({ dataDir });
    try {
      const unauth = await fetch(`http://127.0.0.1:${server.port}/api/sessions/${sessionId}/attachments/${storedName}`);
      expect(unauth.status).toBe(401);

      const okRes = await fetch(
        `http://127.0.0.1:${server.port}/api/sessions/${sessionId}/attachments/${storedName}`,
        { headers: { Authorization: `Bearer ${server.token}` } },
      );
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get('content-type')).toContain('image/png');
      const body = Buffer.from(await okRes.arrayBuffer());
      expect(body.equals(png)).toBe(true);

      const badRes = await fetch(
        `http://127.0.0.1:${server.port}/api/sessions/${sessionId}/attachments/not-a-hash.png`,
        { headers: { Authorization: `Bearer ${server.token}` } },
      );
      expect(badRes.status).toBe(400);
    } finally {
      await server.close();
    }
  });
});

describe('removeCheckoutAttachments', () => {
  function writeCheckoutCopy(checkout: string, sessionId: string, name: string): string {
    const dir = path.join(checkout, '.ai-attachments', sessionId);
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, 'copy');
    return filePath;
  }

  it('removes only the deleted session folder and keeps the shared folder while other sessions use it', async () => {
    const checkout = makeTempDir('attach-remove-');
    writeCheckoutCopy(checkout, 'sess-gone', 'a.pdf');
    const kept = writeCheckoutCopy(checkout, 'sess-kept', 'b.pdf');

    await removeCheckoutAttachments(checkout, 'sess-gone');

    expect(fs.existsSync(path.join(checkout, '.ai-attachments', 'sess-gone'))).toBe(false);
    expect(fs.readFileSync(kept, 'utf8')).toBe('copy');
  });

  it('removes the shared folder when the last session folder is gone', async () => {
    const checkout = makeTempDir('attach-remove-last-');
    writeCheckoutCopy(checkout, 'sess-last', 'a.pdf');

    await removeCheckoutAttachments(checkout, 'sess-last');

    expect(fs.existsSync(path.join(checkout, '.ai-attachments'))).toBe(false);
  });

  it('does nothing when the session copied no files or the checkout is gone', async () => {
    const checkout = makeTempDir('attach-remove-none-');

    await expect(removeCheckoutAttachments(checkout, 'sess-none')).resolves.toBeUndefined();
    await expect(removeCheckoutAttachments(path.join(checkout, 'missing'), 'sess-none')).resolves.toBeUndefined();
    expect(fs.existsSync(checkout)).toBe(true);
  });

  it('does not follow a symlinked attachments folder out of the checkout', async () => {
    const checkout = makeTempDir('attach-remove-link-');
    const outside = makeTempDir('attach-remove-outside-');
    const outsideFile = writeCheckoutCopy(outside, 'sess-link', 'secret.txt');
    fs.symlinkSync(path.join(outside, '.ai-attachments'), path.join(checkout, '.ai-attachments'));

    await removeCheckoutAttachments(checkout, 'sess-link');

    expect(fs.readFileSync(outsideFile, 'utf8')).toBe('copy');
    expect(fs.lstatSync(path.join(checkout, '.ai-attachments')).isSymbolicLink()).toBe(true);
  });

  it('does not follow a symlinked session folder out of the checkout', async () => {
    const checkout = makeTempDir('attach-remove-session-link-');
    const outside = makeTempDir('attach-remove-session-outside-');
    const outsideFile = path.join(outside, 'secret.txt');
    fs.writeFileSync(outsideFile, 'secret');
    fs.mkdirSync(path.join(checkout, '.ai-attachments'));
    fs.symlinkSync(outside, path.join(checkout, '.ai-attachments', 'sess-link'));

    await removeCheckoutAttachments(checkout, 'sess-link');

    expect(fs.readFileSync(outsideFile, 'utf8')).toBe('secret');
    expect(fs.lstatSync(path.join(checkout, '.ai-attachments', 'sess-link')).isSymbolicLink()).toBe(true);
  });
});
