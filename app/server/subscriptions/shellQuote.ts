export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const HOME_PREFIX = '~/';

export function shellQuotePath(value: string): string {
  if (!value.startsWith(HOME_PREFIX)) {
    return shellQuote(value);
  }
  return `${HOME_PREFIX}${shellQuote(value.slice(HOME_PREFIX.length))}`;
}
