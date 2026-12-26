// Match hashed stored attachment filenames (<sha256>.<ext>).
export const STORED_ATTACHMENT_NAME_RE = /^[a-f0-9]{64}\.[a-z0-9]+$/i;

export function sessionAttachmentPath(sessionId: string, storedName: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(storedName)}`;
}
