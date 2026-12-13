export const MAX_SESSION_TITLE_LENGTH = 120;

export function normalizeSessionTitle(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const title = value.trim();
  return title && title.length <= MAX_SESSION_TITLE_LENGTH && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(title) ? title : null;
}
