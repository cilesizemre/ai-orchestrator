import { expect, it } from 'vitest';
import { menuCommandFromKey } from '../../web/layout/keyboardShortcuts.js';

it('maps delivered browser shortcuts and accepts shifted punctuation from the keyboard', () => {
  function press(key: string, modifiers: KeyboardEventInit = {}) {
    return menuCommandFromKey(new KeyboardEvent('keydown', { key, metaKey: true, ...modifiers }));
  }
  expect(press(',')).toBe('open-settings');
  expect(press('n', { metaKey: false, ctrlKey: true })).toBe('new-session');
  expect(press('}', { shiftKey: true })).toBe('next-session');
  expect(press('{', { shiftKey: true })).toBe('previous-session');
  expect(press('S', { shiftKey: true })).toBe('toggle-summary');
  expect(press('.')).toBe('stop-session');
  expect(press('n', { altKey: true })).toBeNull();
  expect(press('n', { repeat: true })).toBeNull();
  expect(press('n', { metaKey: false })).toBeNull();
  expect(press('n', { isComposing: true })).toBeNull();
  const handled = new KeyboardEvent('keydown', { key: 'n', metaKey: true, cancelable: true });
  handled.preventDefault();
  expect(menuCommandFromKey(handled)).toBeNull();
});
