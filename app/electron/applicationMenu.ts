import type { MenuItemConstructorOptions } from 'electron';
import type { MenuCommand } from '../shared/menuCommands.js';

export function buildApplicationMenuTemplate({
  name,
  isPackaged,
  dispatch,
  checkForUpdates,
}: {
  name: string;
  isPackaged: boolean;
  dispatch: (command: MenuCommand) => void;
  checkForUpdates: () => void;
}): MenuItemConstructorOptions[] {
  const item = (id: MenuCommand, label: string, accelerator: string): MenuItemConstructorOptions => ({
    id,
    label,
    accelerator,
    click: () => dispatch(id),
  });
  const developmentItems: MenuItemConstructorOptions[] = isPackaged ? [] : [
    { role: 'reload' },
    { role: 'forceReload' },
    { role: 'toggleDevTools' },
    { type: 'separator' },
  ];

  return [
    {
      label: name,
      submenu: [
        { role: 'about' },
        { id: 'check-for-updates', label: 'Check for Updates…', click: checkForUpdates },
        { type: 'separator' },
        item('open-settings', 'Settings…', 'CmdOrCtrl+,'),
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'File',
      submenu: [
        item('new-session', 'New Session', 'CmdOrCtrl+N'),
        { type: 'separator' },
        { role: 'close' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        ...developmentItems,
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Session',
      submenu: [
        item('next-session', 'Next Session', 'CmdOrCtrl+Shift+]'),
        item('previous-session', 'Previous Session', 'CmdOrCtrl+Shift+['),
        item('toggle-summary', 'Toggle Summary', 'CmdOrCtrl+Shift+S'),
        { type: 'separator' },
        item('stop-session', 'Stop', 'CmdOrCtrl+.'),
      ],
    },
    { role: 'windowMenu' },
  ];
}
