import type { MenuCommand } from '../../shared/menuCommands.js';

export function menuCommandFromKey(event: KeyboardEvent): MenuCommand | null {
  if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.metaKey === event.ctrlKey) {
    return null;
  }
  const key = event.key.toLowerCase();
  if (event.shiftKey) {
    if (key === ']' || key === '}') return 'next-session';
    if (key === '[' || key === '{') return 'previous-session';
    if (key === 's') return 'toggle-summary';
  } else {
    if (key === ',') return 'open-settings';
    if (key === 'n') return 'new-session';
    if (key === '.') return 'stop-session';
  }
  return null;
}
