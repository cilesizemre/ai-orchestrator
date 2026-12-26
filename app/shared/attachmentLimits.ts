export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

const MESSAGE_TEXT_ALLOWANCE_BYTES = 16 * 1024 * 1024;

function base64Length(bytes: number): number {
  return Math.ceil(bytes / 3) * 4;
}

export const MAX_CLIENT_MESSAGE_BYTES = base64Length(MAX_ATTACHMENT_BYTES) + MESSAGE_TEXT_ALLOWANCE_BYTES;

function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function attachmentTooLargeMessage(name: string, size: number): string {
  return `Attachment "${name}" is ${formatMegabytes(size)}. Files over ${formatMegabytes(MAX_ATTACHMENT_BYTES)} cannot be attached.`;
}

export function uploadsTooLargeMessage(name: string): string {
  return `"${name}" was not attached. Uploaded files in one message must total ${formatMegabytes(MAX_ATTACHMENT_BYTES)} or less.`;
}
