export const MAX_SLUG_LENGTH = 32;

const VALID_WORKTREE_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

export function isValidWorktreeSlug(slug: string): boolean {
  return slug === slug.trim() && VALID_WORKTREE_SLUG_RE.test(slug);
}

// Combining diacritical marks stripped after NFKD normalization.
const COMBINING_MARKS_RE = /[\u0300-\u036f]/g;
// Runs of characters outside lowercase ASCII alphanumerics.
const NON_SLUG_CHARS_RE = /[^a-z0-9]+/g;
// Leading or trailing hyphens on a slug.
const EDGE_HYPHENS_RE = /^-+|-+$/g;
// Trailing hyphens on a truncated slug prefix.
export const TRAILING_HYPHENS_RE = /-+$/;

export function slugBase(text: string): string {
  const cleaned = text
    .normalize('NFKD')
    .replace(COMBINING_MARKS_RE, '')
    .toLowerCase()
    .replace(NON_SLUG_CHARS_RE, '-')
    .replace(EDGE_HYPHENS_RE, '');
  return cleaned.slice(0, MAX_SLUG_LENGTH).replace(TRAILING_HYPHENS_RE, '');
}
