import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { ContentBlock } from '@agentclientprotocol/sdk';
import { attachmentTooLargeMessage, MAX_ATTACHMENT_BYTES } from '../../shared/attachmentLimits.js';
import type { AttachmentRef, PromptAttachmentInput } from '../../shared/types.js';
import { loginPath } from '../env/loginPath.js';

const execFileAsync = promisify(execFile);

export const MAX_IMAGE_DIMENSION = 2000;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_TEXT_BYTES = 1024 * 1024;
export const SUPPORTED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

const SIPS_BIN = '/usr/bin/sips';
const SIPS_TIMEOUT_MS = 30_000;
const GIT_TIMEOUT_MS = 5_000;

const IMAGE_EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.dng': 'image/x-adobe-dng',
};

const TEXT_EXT_TO_MIME: Record<string, string> = {
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.json': 'application/json',
  '.jsonc': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.mts': 'text/typescript',
  '.cts': 'text/typescript',
  '.js': 'text/javascript',
  '.jsx': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.py': 'text/x-python',
  '.rb': 'text/x-ruby',
  '.go': 'text/x-go',
  '.rs': 'text/x-rust',
  '.java': 'text/x-java-source',
  '.kt': 'text/x-kotlin',
  '.kts': 'text/x-kotlin',
  '.swift': 'text/x-swift',
  '.c': 'text/x-c',
  '.cc': 'text/x-c++',
  '.cpp': 'text/x-c++',
  '.h': 'text/x-c',
  '.hpp': 'text/x-c++',
  '.cs': 'text/x-csharp',
  '.sh': 'text/x-shellscript',
  '.bash': 'text/x-shellscript',
  '.zsh': 'text/x-shellscript',
  '.fish': 'text/x-shellscript',
  '.yml': 'text/yaml',
  '.yaml': 'text/yaml',
  '.toml': 'application/toml',
  '.ini': 'text/plain',
  '.conf': 'text/plain',
  '.cfg': 'text/plain',
  '.env': 'text/plain',
  '.css': 'text/css',
  '.scss': 'text/x-scss',
  '.less': 'text/x-less',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.xml': 'application/xml',
  '.sql': 'application/sql',
  '.graphql': 'application/graphql',
  '.gql': 'application/graphql',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.log': 'text/plain',
  '.diff': 'text/x-diff',
  '.patch': 'text/x-diff',
  '.lock': 'text/plain',
  '.plist': 'application/xml',
};

const TEXT_MIME_EXACT = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/x-javascript',
  'application/typescript',
  'application/x-sh',
  'application/x-httpd-php',
  'application/yaml',
  'application/x-yaml',
  'application/toml',
  'application/sql',
  'application/graphql',
  'application/x-ndjson',
  'application/ld+json',
]);

const TEXT_BASENAMES = new Set([
  'makefile',
  'dockerfile',
  'readme',
  'license',
  'procfile',
  'gemfile',
  'rakefile',
  'justfile',
  '.gitignore',
  '.gitattributes',
  '.editorconfig',
  '.npmrc',
  '.nvmrc',
]);

const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

// Match simple alphanumeric file extensions for safe stored filenames.
const SAFE_EXT_RE = /^\.[a-z0-9]+$/i;

export type ImageDownscaler = (
  buf: Buffer,
  mimeType: string,
  maxDim: number,
  maxBytes: number,
) => Promise<{ data: Buffer; mimeType: string }>;

export interface PrepareAttachmentsOptions {
  sessionId: string;
  attachments: PromptAttachmentInput[];
  checkoutPath: string;
  attachmentsDir: string;
  getPath?: () => Promise<string>;
  baseEnv?: NodeJS.ProcessEnv;
  downscaleImage?: ImageDownscaler;
  signal?: AbortSignal;
}

export interface PreparedAttachmentsResult {
  blocks: ContentBlock[];
  refs: AttachmentRef[];
}

function normalizeMime(raw: string): string {
  return raw.split(';')[0]?.trim().toLowerCase() ?? '';
}

function resolveMimeType(name: string, rawMime: string): string {
  const mime = normalizeMime(rawMime);
  if (mime === 'image/jpg') {
    return 'image/jpeg';
  }
  if (mime && mime !== 'application/octet-stream') {
    return mime;
  }
  const ext = path.extname(name).toLowerCase();
  if (IMAGE_EXT_TO_MIME[ext]) {
    return IMAGE_EXT_TO_MIME[ext]!;
  }
  if (TEXT_EXT_TO_MIME[ext]) {
    return TEXT_EXT_TO_MIME[ext]!;
  }
  return mime || 'application/octet-stream';
}

function isImageInput(name: string, mimeType: string): boolean {
  if (mimeType.startsWith('image/')) {
    return true;
  }
  const ext = path.extname(name).toLowerCase();
  return ext in IMAGE_EXT_TO_MIME;
}

export function isTextLikeFile(name: string, mimeType: string, bytes: Buffer): boolean {
  if (bytes.includes(0)) {
    return false;
  }
  const mime = normalizeMime(mimeType);
  if (mime.startsWith('text/') || TEXT_MIME_EXACT.has(mime) || mime.endsWith('+json') || mime.endsWith('+xml')) {
    return true;
  }
  const ext = path.extname(name).toLowerCase();
  if (ext in TEXT_EXT_TO_MIME) {
    return true;
  }
  const base = path.basename(name).toLowerCase();
  return TEXT_BASENAMES.has(base);
}

function readUInt24LE(buf: Buffer, offset: number): number {
  return (buf[offset] ?? 0) | ((buf[offset + 1] ?? 0) << 8) | ((buf[offset + 2] ?? 0) << 16);
}

export function readImageDimensions(buf: Buffer, mimeType: string): { width: number; height: number } | null {
  if (mimeType === 'image/png') {
    if (
      buf.length >= 24 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47
    ) {
      return {
        width: buf.readUInt32BE(16),
        height: buf.readUInt32BE(20),
      };
    }
    return null;
  }

  if (mimeType === 'image/gif') {
    if (buf.length >= 10 && (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a')) {
      return {
        width: buf.readUInt16LE(6),
        height: buf.readUInt16LE(8),
      };
    }
    return null;
  }

  if (mimeType === 'image/jpeg') {
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
      return null;
    }
    let offset = 2;
    while (offset + 4 <= buf.length) {
      if (buf[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < buf.length && buf[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= buf.length) {
        break;
      }
      const marker = buf[offset]!;
      offset += 1;
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      if (offset + 2 > buf.length) {
        break;
      }
      const segmentLen = buf.readUInt16BE(offset);
      if (segmentLen < 2 || offset + segmentLen > buf.length) {
        break;
      }
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && offset + 7 <= buf.length) {
        return {
          height: buf.readUInt16BE(offset + 3),
          width: buf.readUInt16BE(offset + 5),
        };
      }
      offset += segmentLen;
    }
    return null;
  }

  if (mimeType === 'image/webp') {
    if (
      buf.length < 30 ||
      buf.subarray(0, 4).toString('ascii') !== 'RIFF' ||
      buf.subarray(8, 12).toString('ascii') !== 'WEBP'
    ) {
      return null;
    }
    const chunk = buf.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8 ' && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      return {
        width: buf.readUInt16LE(26) & 0x3fff,
        height: buf.readUInt16LE(28) & 0x3fff,
      };
    }
    if (chunk === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      return {
        width: (bits & 0x3fff) + 1,
        height: ((bits >> 14) & 0x3fff) + 1,
      };
    }
    if (chunk === 'VP8X' && buf.length >= 30) {
      return {
        width: readUInt24LE(buf, 24) + 1,
        height: readUInt24LE(buf, 27) + 1,
      };
    }
    return null;
  }

  return null;
}

export async function downscaleImageWithSips(
  buf: Buffer,
  mimeType: string,
  maxDim: number,
  maxBytes: number,
): Promise<{ data: Buffer; mimeType: string }> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-orch-img-'));
  const inExt = MIME_TO_EXT[mimeType] ?? 'png';
  const inputPath = path.join(tempDir, `in.${inExt}`);

  try {
    await fs.writeFile(inputPath, buf);

    const primaryFormat = mimeType === 'image/webp' ? 'png' : inExt === 'jpg' ? 'jpeg' : inExt;
    const primaryMime = primaryFormat === 'jpeg' ? 'image/jpeg' : `image/${primaryFormat}`;
    const primaryOut = path.join(tempDir, `out.${primaryFormat === 'jpeg' ? 'jpg' : primaryFormat}`);

    const args = ['-Z', String(maxDim)];
    if (mimeType === 'image/webp') {
      args.push('-s', 'format', 'png');
    }
    args.push(inputPath, '--out', primaryOut);

    await execFileAsync(SIPS_BIN, args, { shell: false, timeout: SIPS_TIMEOUT_MS });
    let bestData = await fs.readFile(primaryOut);
    let bestMime = primaryMime;

    if (bestData.length <= maxBytes) {
      return { data: bestData, mimeType: bestMime };
    }

    const attempts: Array<{ size: number; quality: string }> = [
      { size: maxDim, quality: '82' },
      { size: maxDim, quality: '65' },
      { size: maxDim, quality: '50' },
      { size: Math.min(maxDim, 1500), quality: '70' },
      { size: Math.min(maxDim, 1000), quality: '60' },
    ];

    for (const attempt of attempts) {
      const jpegOut = path.join(tempDir, `out-${attempt.size}-${attempt.quality}.jpg`);
      await execFileAsync(
        SIPS_BIN,
        [
          '-Z',
          String(attempt.size),
          '-s',
          'format',
          'jpeg',
          '-s',
          'formatOptions',
          attempt.quality,
          inputPath,
          '--out',
          jpegOut,
        ],
        { shell: false, timeout: SIPS_TIMEOUT_MS },
      );
      const candidate = await fs.readFile(jpegOut);
      if (candidate.length < bestData.length) {
        bestData = candidate;
        bestMime = 'image/jpeg';
      }
      if (candidate.length <= maxBytes) {
        return { data: candidate, mimeType: 'image/jpeg' };
      }
    }

    return { data: bestData, mimeType: bestMime };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function ensureAiAttachmentsExcluded(checkoutPath: string, env: NodeJS.ProcessEnv): Promise<void> {
  let gitCommonDir: string;
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', checkoutPath, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { shell: false, env, timeout: GIT_TIMEOUT_MS },
    );
    const trimmed = stdout.trim();
    if (!trimmed) {
      return;
    }
    gitCommonDir = trimmed;
  } catch {
    return;
  }

  const infoDir = path.join(gitCommonDir, 'info');
  const excludePath = path.join(infoDir, 'exclude');
  await fs.mkdir(infoDir, { recursive: true });

  let existing = '';
  try {
    existing = await fs.readFile(excludePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }

  const lines = existing.split('\n').map((line) => line.trim());
  if (lines.includes('.ai-attachments/') || lines.includes('.ai-attachments')) {
    return;
  }

  const prefix = existing.length === 0 || existing.endsWith('\n') ? '' : '\n';
  await fs.writeFile(excludePath, `${existing}${prefix}.ai-attachments/\n`, 'utf8');
}

function sanitizeFilename(name: string): string {
  const base = path.basename(name).replace(/[\0/\\]/g, '_').trim();
  if (!base || base === '.' || base === '..') {
    return 'attachment.bin';
  }
  return base;
}

function storedExtension(name: string, mimeType: string, kind: 'image' | 'text' | 'file'): string {
  if (kind === 'image' && MIME_TO_EXT[mimeType]) {
    return `.${MIME_TO_EXT[mimeType]}`;
  }
  const ext = path.extname(name).toLowerCase();
  if (SAFE_EXT_RE.test(ext)) {
    return ext;
  }
  return kind === 'text' ? '.txt' : '.bin';
}

async function resolveInsideCheckout(filePath: string, checkoutPath: string): Promise<string | null> {
  try {
    const [realFile, realCheckout] = await Promise.all([
      fs.realpath(filePath),
      fs.realpath(checkoutPath),
    ]);
    const rel = path.relative(realCheckout, realFile);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      return realFile;
    }
    return null;
  } catch {
    const absFile = path.resolve(filePath);
    const absCheckout = path.resolve(checkoutPath);
    const rel = path.relative(absCheckout, absFile);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      return absFile;
    }
    return null;
  }
}

type AttachmentSource = { kind: 'path'; path: string; size: number } | { kind: 'data'; bytes: Buffer };

function assertAttachmentSize(safeName: string, size: number): void {
  if (size > MAX_ATTACHMENT_BYTES) {
    throw new Error(attachmentTooLargeMessage(safeName, size));
  }
}

async function statAttachmentPath(filePath: string, safeName: string) {
  try {
    return await fs.stat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`Attachment "${safeName}" was not found at ${filePath}`, { cause: err });
    }
    throw err;
  }
}

async function openAttachmentSource(input: PromptAttachmentInput, safeName: string): Promise<AttachmentSource> {
  if (typeof input.path === 'string' && input.path.length > 0) {
    const stat = await statAttachmentPath(input.path, safeName);
    if (!stat.isFile()) {
      throw new Error(`Attachment "${safeName}" is not a regular file`);
    }
    assertAttachmentSize(safeName, stat.size);
    return { kind: 'path', path: input.path, size: stat.size };
  }
  if (typeof input.dataBase64 === 'string') {
    assertAttachmentSize(safeName, Buffer.byteLength(input.dataBase64, 'base64'));
    return { kind: 'data', bytes: Buffer.from(input.dataBase64, 'base64') };
  }
  throw new Error(`Attachment "${input.name}" has neither path nor data`);
}

interface CheckedAttachment {
  input: PromptAttachmentInput;
  safeName: string;
  source: AttachmentSource;
  mimeType: string;
  image: boolean;
}

async function openCheckedAttachment(input: PromptAttachmentInput): Promise<CheckedAttachment> {
  const safeName = sanitizeFilename(input.name);
  const source = await openAttachmentSource(input, safeName);
  const mimeType = resolveMimeType(safeName, input.mimeType);
  const image = isImageInput(safeName, mimeType);
  if (image && !SUPPORTED_IMAGE_MIMES.has(mimeType)) {
    throw new Error(
      `Unsupported image type (${mimeType}) for "${safeName}". Supported types: PNG, JPEG, GIF, WebP.`,
    );
  }
  return { input, safeName, source, mimeType, image };
}

export async function validateAttachments(attachments: PromptAttachmentInput[]): Promise<void> {
  for (const input of attachments) {
    await openCheckedAttachment(input);
  }
}

function sourceSize(source: AttachmentSource): number {
  return source.kind === 'path' ? source.size : source.bytes.length;
}

function readSource(source: AttachmentSource): Promise<Buffer> {
  return source.kind === 'path' ? fs.readFile(source.path) : Promise.resolve(source.bytes);
}

async function hashFile(filePath: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  await pipeline(createReadStream(filePath), hash);
  return hash.digest('hex');
}

function hashSource(source: AttachmentSource): Promise<string> {
  return source.kind === 'path'
    ? hashFile(source.path)
    : Promise.resolve(crypto.createHash('sha256').update(source.bytes).digest('hex'));
}

function writeSource(source: AttachmentSource, targetPath: string): Promise<void> {
  return source.kind === 'path' ? fs.copyFile(source.path, targetPath) : fs.writeFile(targetPath, source.bytes);
}

function checkoutAttachmentsRoot(checkoutPath: string): string {
  return path.join(checkoutPath, '.ai-attachments');
}

async function realpathIfExists(target: string): Promise<string | null> {
  try {
    return await fs.realpath(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

async function removeDirIfEmpty(dir: string): Promise<void> {
  try {
    await fs.rmdir(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOTEMPTY' && code !== 'ENOENT') {
      throw err;
    }
  }
}

export async function removeCheckoutAttachments(checkoutPath: string, sessionId: string): Promise<void> {
  const realCheckout = await realpathIfExists(checkoutPath);
  if (!realCheckout) {
    return;
  }
  const realRoot = checkoutAttachmentsRoot(realCheckout);
  const expectedDir = path.join(realRoot, sessionId);
  if (path.dirname(expectedDir) !== realRoot) {
    return;
  }
  const realDir = await realpathIfExists(path.join(checkoutAttachmentsRoot(checkoutPath), sessionId));
  if (realDir !== expectedDir) {
    return;
  }
  await fs.rm(realDir, { recursive: true, force: true });
  await removeDirIfEmpty(realRoot);
}

async function copyIntoCheckoutAttachments(
  checkoutPath: string,
  sessionId: string,
  safeName: string,
  source: AttachmentSource,
  hash: string,
  env: NodeJS.ProcessEnv,
): Promise<{ targetPath: string; relativePath: string }> {
  const targetDir = path.join(checkoutAttachmentsRoot(checkoutPath), sessionId);
  await fs.mkdir(targetDir, { recursive: true });
  await ensureAiAttachmentsExcluded(checkoutPath, env);

  let targetPath = path.join(targetDir, safeName);
  try {
    const existingHash = await hashFile(targetPath);
    if (existingHash !== hash) {
      const ext = path.extname(safeName);
      const stem = ext ? safeName.slice(0, -ext.length) : safeName;
      targetPath = path.join(targetDir, `${stem}-${hash.slice(0, 8)}${ext}`);
      await writeSource(source, targetPath);
    }
  } catch {
    await writeSource(source, targetPath);
  }

  return {
    targetPath,
    relativePath: path.relative(checkoutPath, targetPath),
  };
}

export async function prepareAttachments(opts: PrepareAttachmentsOptions): Promise<PreparedAttachmentsResult> {
  if (opts.attachments.length === 0) {
    return { blocks: [], refs: [] };
  }
  opts.signal?.throwIfAborted();

  await fs.mkdir(opts.attachmentsDir, { recursive: true });
  const downscaler = opts.downscaleImage ?? downscaleImageWithSips;
  const resolvedPath = await (opts.getPath ?? loginPath)();
  const env: NodeJS.ProcessEnv = { ...(opts.baseEnv ?? process.env), PATH: resolvedPath };

  const blocks: ContentBlock[] = [];
  const refs: AttachmentRef[] = [];

  for (let i = 0; i < opts.attachments.length; i += 1) {
    opts.signal?.throwIfAborted();
    const checked = await openCheckedAttachment(opts.attachments[i]!);
    const { input, safeName, source } = checked;
    let mimeType = checked.mimeType;

    if (checked.image) {
      let bytes = await readSource(source);
      const dims = readImageDimensions(bytes, mimeType);
      const exceedsDim = dims !== null && Math.max(dims.width, dims.height) > MAX_IMAGE_DIMENSION;
      const exceedsSize = bytes.length > MAX_IMAGE_BYTES;

      if (exceedsDim || exceedsSize) {
        const downscaled = await downscaler(bytes, mimeType, MAX_IMAGE_DIMENSION, MAX_IMAGE_BYTES);
        bytes = downscaled.data;
        mimeType = downscaled.mimeType;
      }

      if (bytes.length > MAX_IMAGE_BYTES) {
        throw new Error(`Image "${safeName}" exceeds the 5 MB limit even after downscaling`);
      }

      opts.signal?.throwIfAborted();
      const hash = crypto.createHash('sha256').update(bytes).digest('hex');
      const storedName = `${hash}${storedExtension(safeName, mimeType, 'image')}`;
      await fs.writeFile(path.join(opts.attachmentsDir, storedName), bytes);

      blocks.push({
        type: 'image',
        mimeType,
        data: bytes.toString('base64'),
      });
      refs.push({
        id: `${hash.slice(0, 12)}-${i}`,
        name: safeName,
        mimeType,
        size: bytes.length,
        kind: 'image',
        storedName,
      });
      continue;
    }

    const smallBytes = sourceSize(source) <= MAX_TEXT_BYTES ? await readSource(source) : null;
    if (smallBytes && isTextLikeFile(safeName, mimeType, smallBytes)) {
      opts.signal?.throwIfAborted();
      const bytes = smallBytes;
      const hash = crypto.createHash('sha256').update(bytes).digest('hex');
      const textMime = mimeType === 'application/octet-stream' ? 'text/plain' : mimeType;
      const storedName = `${hash}${storedExtension(safeName, textMime, 'text')}`;
      const storedPath = path.join(opts.attachmentsDir, storedName);
      await fs.writeFile(storedPath, bytes);

      const uri =
        typeof input.path === 'string' && input.path.length > 0
          ? pathToFileURL(path.resolve(input.path)).href
          : pathToFileURL(storedPath).href;

      blocks.push({
        type: 'resource',
        resource: {
          uri,
          mimeType: textMime,
          text: bytes.toString('utf8'),
        },
      });
      refs.push({
        id: `${hash.slice(0, 12)}-${i}`,
        name: safeName,
        mimeType: textMime,
        size: bytes.length,
        kind: 'text',
        storedName,
      });
      continue;
    }

    const hash = await hashSource(source);
    const size = sourceSize(source);
    const storedName = `${hash}${storedExtension(safeName, mimeType, 'file')}`;
    opts.signal?.throwIfAborted();
    await writeSource(source, path.join(opts.attachmentsDir, storedName));

    const insidePath =
      typeof input.path === 'string' && input.path.length > 0
        ? await resolveInsideCheckout(input.path, opts.checkoutPath)
        : null;

    let targetPath: string;
    let copiedToCheckout: string | undefined;
    if (insidePath) {
      targetPath = insidePath;
    } else {
      opts.signal?.throwIfAborted();
      const copied = await copyIntoCheckoutAttachments(
        opts.checkoutPath,
        opts.sessionId,
        safeName,
        source,
        hash,
        env,
      );
      targetPath = copied.targetPath;
      copiedToCheckout = copied.relativePath;
    }

    blocks.push({
      type: 'resource_link',
      name: safeName,
      uri: pathToFileURL(targetPath).href,
      mimeType,
      size,
    });
    refs.push({
      id: `${hash.slice(0, 12)}-${i}`,
      name: safeName,
      mimeType,
      size,
      kind: 'file',
      storedName,
      ...(copiedToCheckout ? { copiedToCheckout } : {}),
    });
  }

  return { blocks, refs };
}

export function buildPromptBlocks(text: string, attachmentBlocks: ContentBlock[]): ContentBlock[] {
  if (text.length > 0 || attachmentBlocks.length === 0) {
    return [{ type: 'text', text }, ...attachmentBlocks];
  }
  return [...attachmentBlocks];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function sanitizePromptMessage(message: unknown, refs: AttachmentRef[] | undefined): unknown {
  if (!isRecord(message) || !isRecord(message.params)) {
    return message;
  }
  const rawPrompt = message.params.prompt;
  const sanitizedPrompt = Array.isArray(rawPrompt)
    ? rawPrompt.map((block) => {
        if (!isRecord(block)) {
          return block;
        }
        if (block.type === 'image') {
          return { ...block, data: '' };
        }
        if (block.type === 'resource' && isRecord(block.resource)) {
          return {
            ...block,
            resource: {
              ...block.resource,
              text: '',
            },
          };
        }
        return block;
      })
    : rawPrompt;

  return {
    ...message,
    params: {
      ...message.params,
      prompt: sanitizedPrompt,
      ...(refs && refs.length > 0 ? { _attachments: refs } : {}),
    },
  };
}
