import type { MenuItemConstructorOptions } from 'electron';
import { expect, it, vi } from 'vitest';
import { buildApplicationMenuTemplate } from '../../electron/applicationMenu.js';

function submenu(template: MenuItemConstructorOptions[], name: string): MenuItemConstructorOptions[] {
  const items = template.find((entry) => entry.label === name)?.submenu;
  if (!Array.isArray(items)) throw new Error(`Missing ${name} menu`);
  return items;
}

it('sets the native accelerator and command for every app and session menu item', () => {
  const dispatch = vi.fn();
  const template = buildApplicationMenuTemplate({
    name: 'ai-orchestrator',
    isPackaged: true,
    dispatch,
    checkForUpdates: vi.fn(),
  });
  const commands = [
    ['ai-orchestrator', 'open-settings', 'Settings…', 'CmdOrCtrl+,'],
    ['File', 'new-session', 'New Session', 'CmdOrCtrl+N'],
    ['Session', 'next-session', 'Next Session', 'CmdOrCtrl+Shift+]'],
    ['Session', 'previous-session', 'Previous Session', 'CmdOrCtrl+Shift+['],
    ['Session', 'toggle-summary', 'Toggle Summary', 'CmdOrCtrl+Shift+S'],
    ['Session', 'stop-session', 'Stop', 'CmdOrCtrl+.'],
  ] as const;
  for (const [menu, id, label, accelerator] of commands) {
    const item = submenu(template, menu).find((entry) => entry.id === id);
    expect(item).toMatchObject({ label, accelerator });
    (item!.click as () => void)();
  }
  expect(dispatch.mock.calls).toEqual(commands.map(([, id]) => [id]));
});

it('offers Check for Updates below About and invokes it in the main process', () => {
  const checkForUpdates = vi.fn();
  const dispatch = vi.fn();
  const template = buildApplicationMenuTemplate({ name: 'ai-orchestrator', isPackaged: true, dispatch, checkForUpdates });
  const [about, check] = submenu(template, 'ai-orchestrator');
  expect(about?.role).toBe('about');
  expect(check).toMatchObject({ id: 'check-for-updates', label: 'Check for Updates…' });
  expect(check?.accelerator).toBeUndefined();
  (check!.click as () => void)();
  expect(checkForUpdates).toHaveBeenCalledOnce();
  expect(dispatch).not.toHaveBeenCalled();
});

it('keeps normal editing, window and zoom roles and restricts reload and DevTools to development', () => {
  const input = { name: 'ai-orchestrator', dispatch: vi.fn(), checkForUpdates: vi.fn() };
  const packaged = buildApplicationMenuTemplate({ ...input, isPackaged: true });
  const development = buildApplicationMenuTemplate({ ...input, isPackaged: false });
  expect(packaged.map(({ role }) => role)).toEqual(expect.arrayContaining(['editMenu', 'windowMenu']));
  const zoomRoles = ['resetZoom', 'zoomIn', 'zoomOut', 'togglefullscreen'];
  expect(submenu(packaged, 'View').flatMap(({ role }) => role ?? [])).toEqual(zoomRoles);
  expect(submenu(development, 'View').flatMap(({ role }) => role ?? [])).toEqual([
    'reload', 'forceReload', 'toggleDevTools', ...zoomRoles,
  ]);
});
