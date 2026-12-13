import type { PromptAttachmentInput } from '../../shared/types.js';

export const SUPPORTED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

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
};

export interface DraftAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  kind: 'image' | 'file';
  previewUrl?: string;
  dataBase64?: string;
  path?: string;
}

function fileExtension(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx).toLowerCase() : '';
}

function inferMimeType(file: File): string {
  const raw = file.type.split(';')[0]?.trim().toLowerCase() ?? '';
  if (raw === 'image/jpg') {
    return 'image/jpeg';
  }
  if (raw) {
    return raw;
  }
  return IMAGE_EXT_TO_MIME[fileExtension(file.name)] ?? 'application/octet-stream';
}

function isImageFile(name: string, mimeType: string): boolean {
  if (mimeType.startsWith('image/')) {
    return true;
  }
  return fileExtension(name) in IMAGE_EXT_TO_MIME;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function extractFilesFromClipboard(clipboardData: DataTransfer | null | undefined): File[] {
  if (!clipboardData) {
    return [];
  }
  const files: File[] = [];
  if (clipboardData.items && clipboardData.items.length > 0) {
    for (const item of Array.from(clipboardData.items)) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) {
          files.push(file);
        }
      }
    }
  }
  if (files.length === 0 && clipboardData.files && clipboardData.files.length > 0) {
    files.push(...Array.from(clipboardData.files));
  }
  return files;
}

export function extractFilesFromDrop(dataTransfer: DataTransfer | null | undefined): File[] {
  if (!dataTransfer) {
    return [];
  }
  if (dataTransfer.files && dataTransfer.files.length > 0) {
    return Array.from(dataTransfer.files);
  }
  const files: File[] = [];
  if (dataTransfer.items) {
    for (const item of Array.from(dataTransfer.items)) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) {
          files.push(file);
        }
      }
    }
  }
  return files;
}

export function hasDragFiles(dataTransfer: DataTransfer | null | undefined): boolean {
  if (!dataTransfer) {
    return false;
  }
  if (dataTransfer.types && Array.from(dataTransfer.types).includes('Files')) {
    return true;
  }
  return (dataTransfer.files?.length ?? 0) > 0;
}

export async function fileToDraftAttachment(file: File): Promise<DraftAttachment> {
  const mimeType = inferMimeType(file);
  const name = file.name || (mimeType === 'image/png' ? 'pasted-image.png' : 'attachment');
  const image = isImageFile(name, mimeType);
  if (image && !SUPPORTED_IMAGE_MIMES.has(mimeType)) {
    throw new Error(
      `Unsupported image type (${mimeType}) for "${name}". Supported types: PNG, JPEG, GIF, WebP.`,
    );
  }

  let diskPath = '';
  try {
    diskPath = window.aiOrchestrator?.getPathForFile(file) ?? '';
  } catch {
    diskPath = '';
  }

  const id =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;

  if (image) {
    const dataBase64 = arrayBufferToBase64(await file.arrayBuffer());
    const previewUrl =
      typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
        ? URL.createObjectURL(file)
        : `data:${mimeType};base64,${dataBase64}`;
    return {
      id,
      name,
      mimeType,
      size: file.size,
      kind: 'image',
      previewUrl,
      dataBase64,
      ...(diskPath ? { path: diskPath } : {}),
    };
  }

  if (diskPath) {
    return {
      id,
      name,
      mimeType,
      size: file.size,
      kind: 'file',
      path: diskPath,
    };
  }

  const dataBase64 = arrayBufferToBase64(await file.arrayBuffer());
  return {
    id,
    name,
    mimeType,
    size: file.size,
    kind: 'file',
    dataBase64,
  };
}

export function draftToPromptInput(draft: DraftAttachment): PromptAttachmentInput {
  return {
    name: draft.name,
    mimeType: draft.mimeType,
    size: draft.size,
    ...(draft.dataBase64 !== undefined ? { dataBase64: draft.dataBase64 } : {}),
    ...(draft.path ? { path: draft.path } : {}),
  };
}

export function revokeDraftPreviews(drafts: DraftAttachment[]): void {
  if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') {
    return;
  }
  for (const draft of drafts) {
    if (draft.previewUrl?.startsWith('blob:')) {
      URL.revokeObjectURL(draft.previewUrl);
    }
  }
}
