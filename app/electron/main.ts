import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  app,
  BrowserWindow,
  clipboard,
  ClipboardItem,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  shell,
} from 'electron';
import { startServer, type NotifyPayload, type RunningServer } from '../server/index.js';
import type { MenuCommand } from '../shared/menuCommands.js';
import { buildApplicationMenuTemplate } from './applicationMenu.js';
import { writePngToClipboard } from './clipboard.js';
import { buildContextMenuTemplate } from './contextMenu.js';
import { handleWindowOpenUrl, openSafeLink } from './links.js';
import { shouldShowNotification } from './notifications.js';
import { QUIT_BUTTON, quitConfirmDialog } from './quitConfirm.js';
import { ServerLockError } from '../server/serverLock.js';
import {
  checkForUpdate,
  createUpdateController,
  readBuildInfo,
  runUpdateBuild,
  type UpdateController,
  type UpdateDialogOptions,
} from '../server/update/updater.js';

app.setName('ai-orchestrator');

const hasInstanceLock = app.requestSingleInstanceLock();
if (!hasInstanceLock) {
  app.quit();
}

let running: RunningServer | null = null;
let unsubscribeNotify: (() => void) | null = null;
let updateController: UpdateController | null = null;
let quitting = false;
let quitPrompt: Promise<void> | null = null;
let openNativeDialogs = 0;
const appWindows = new WeakSet<BrowserWindow>();
const activeNotifications = new Set<Notification>();
const notificationShutdown = new AbortController();
const NOTIFICATION_TIMEOUT_MS = 10_000;

function isAllowedNavigation(targetUrl: string, port: number): boolean {
  try {
    const parsed = new URL(targetUrl);
    const host = parsed.host.toLowerCase();
    return parsed.protocol === 'http:' && (host === `127.0.0.1:${port}` || host === `localhost:${port}`);
  } catch {
    return false;
  }
}

function dispatchMenuCommand(command: MenuCommand): void {
  if (!running || quitting || quitPrompt || openNativeDialogs > 0) return;
  const win = BrowserWindow.getFocusedWindow();
  if (!win || !appWindows.has(win) || win.isDestroyed() || win.webContents.isDestroyed() ||
      !isAllowedNavigation(win.webContents.getURL(), running.port)) return;
  win.webContents.send('ai-orchestrator:menu-command', command);
}

function writePngToSystemClipboard(png: Buffer): Promise<void> {
  const blob = new Blob([new Uint8Array(png)], { type: 'image/png' });
  return clipboard.write([new ClipboardItem({ 'image/png': blob })]);
}

function createWindow(server: RunningServer): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    title: 'ai-orchestrator',
    backgroundColor: '#0d0f14',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.resolve(import.meta.dirname, 'preload.cjs'),
    },
  });

  appWindows.add(win);
  win.webContents.setWindowOpenHandler(({ url }) =>
    handleWindowOpenUrl(url, { openExternal: (target) => shell.openExternal(target) }),
  );
  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedNavigation(targetUrl, server.port)) {
      event.preventDefault();
    }
  });
  win.webContents.on('context-menu', (_event, params) => {
    const template = buildContextMenuTemplate(params, {
      copyImage: () => win.webContents.copyImageAt(params.x, params.y),
    });
    if (template.length === 0) {
      return;
    }
    Menu.buildFromTemplate(template).popup({ window: win });
  });

  void win.loadURL(server.url);
  return win;
}

function focusWindowForSession(sessionId?: string): void {
  if (!running) {
    return;
  }
  let win = BrowserWindow.getAllWindows().find((item) => !item.isDestroyed());
  if (!win) {
    win = createWindow(running);
  }
  if (win.isMinimized()) {
    win.restore();
  }
  win.show();
  win.focus();

  if (sessionId) {
    const hash = `#/session/${encodeURIComponent(sessionId)}`;
    const navigateToSession = (): void => {
      if (!win || win.isDestroyed()) {
        return;
      }
      void win.webContents.executeJavaScript(`window.location.hash = ${JSON.stringify(hash)};`);
    };
    if (win.webContents.isLoading()) {
      win.webContents.once('did-finish-load', navigateToSession);
    } else {
      navigateToSession();
    }
  }
}

async function sendDesktopNotification(payload: NotifyPayload): Promise<void> {
  notificationShutdown.signal.throwIfAborted();
  const windows = BrowserWindow.getAllWindows()
    .filter((win) => !win.isDestroyed())
    .map((win) => ({
      focused: win.isFocused(),
      url: win.webContents.getURL(),
    }));
  if (!shouldShowNotification(payload, windows)) {
    return;
  }
  if (!Notification.isSupported()) {
    throw new Error('Desktop notifications are unavailable on this system.');
  }

  const notification = new Notification({
    title: payload.title,
    body: payload.body,
    silent: !payload.sound,
  });
  activeNotifications.add(notification);
  notification.once('click', () => {
    activeNotifications.delete(notification);
    focusWindowForSession(payload.sessionId);
  });
  notification.once('close', () => {
    activeNotifications.delete(notification);
  });

  const signal = AbortSignal.any([notificationShutdown.signal, AbortSignal.timeout(NOTIFICATION_TIMEOUT_MS)]);
  try {
    await new Promise<void>((resolve, reject) => {
      function cleanup(): void {
        notification.off('show', onShow);
        notification.off('failed', onFailed);
        signal.removeEventListener('abort', onAbort);
      }

      function onShow(): void {
        cleanup();
        resolve();
      }

      function onFailed(_event: unknown, error: string): void {
        cleanup();
        reject(new Error(`The system could not show the notification. ${error}`));
      }

      function onAbort(): void {
        cleanup();
        reject(notificationShutdown.signal.reason ?? new Error('The system did not confirm the notification. Try again.'));
      }

      notification.once('show', onShow);
      notification.once('failed', onFailed);
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        notification.show();
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  } catch (error) {
      activeNotifications.delete(notification);
    throw error;
  }
}

function attachNotifications(server: RunningServer): () => void {
  return server.bus.on('notify', (payload) => {
    if (quitting || !Notification.isSupported()) {
      return;
    }
    void sendDesktopNotification(payload).catch((error: unknown) => {
      if (!quitting) process.stderr.write(`ai-orchestrator: desktop notification failed: ${String(error)}\n`);
    });
  });
}

async function shutdownServer(): Promise<void> {
  if (updateController) {
    updateController.stop();
    updateController = null;
  }
  if (unsubscribeNotify) {
    unsubscribeNotify();
    unsubscribeNotify = null;
  }
  notificationShutdown.abort(new Error('The desktop app is shutting down.'));
  activeNotifications.clear();
  const server = running;
  running = null;
  if (server) {
    await server.close();
  }
}

async function showMessageDialog(options: UpdateDialogOptions): Promise<number> {
  const win =
    BrowserWindow.getFocusedWindow() ??
    BrowserWindow.getAllWindows().find((item) => !item.isDestroyed());
  openNativeDialogs += 1;
  try {
    const result = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
    return result.response;
  } finally {
    openNativeDialogs -= 1;
  }
}

async function restartApp(installedAppPath: string | null): Promise<void> {
  quitting = true;
  await shutdownServer();
  const targetApp = installedAppPath ?? path.join(os.homedir(), 'Applications', 'ai-orchestrator.app');
  const execPath = path.join(targetApp, 'Contents', 'MacOS', 'ai-orchestrator');
  if (fsSync.existsSync(execPath)) {
    app.relaunch({ execPath });
  } else {
    app.relaunch();
  }
  app.exit(0);
}

async function attachUpdater(server: RunningServer, dataDir: string): Promise<void> {
  if (!app.isPackaged || !server.aiHome) {
    return;
  }
  const buildInfoPath = path.resolve(import.meta.dirname, '..', 'build-info.json');
  const buildInfo = await readBuildInfo(buildInfoPath);
  if (!buildInfo || quitting || running !== server) {
    return;
  }
  const aiHome = server.aiHome;
  updateController = createUpdateController({
    checkForUpdate: () => checkForUpdate({ aiHome, builtCommit: buildInfo.commit }),
    runUpdateBuild: (check) => runUpdateBuild({ aiHome, dataDir, approvedCommit: check.headCommit }),
    showDialog: showMessageDialog,
    openPath: async (targetPath) => {
      await shell.openPath(targetPath);
    },
    setUpdating: (updating) => server.setUpdating(updating),
    getActiveSessionCount: () => server.getActiveSessionCount(),
    restartApp,
  });
  updateController.start();
}

function canCheckForUpdatesFromMenu(): boolean {
  return running !== null && !quitting && !quitPrompt && openNativeDialogs === 0;
}

async function checkForUpdatesFromMenu(updaterReady: Promise<void>): Promise<void> {
  if (!canCheckForUpdatesFromMenu()) return;
  await updaterReady;
  if (!canCheckForUpdatesFromMenu()) return;

  if (updateController) {
    await updateController.checkNow({ interactive: true });
  } else {
    await showMessageDialog({
      type: 'info',
      message: 'Check for Updates is unavailable',
      detail: 'From the ai-orchestrator source checkout, run npm --prefix app run package and npm --prefix app run install-app. Open the installed app with AI_ORCHESTRATOR_HOME set to that checkout if the app cannot find it.',
      buttons: ['OK'],
    });
  }
}

async function confirmQuit(server: RunningServer): Promise<boolean> {
  const options = quitConfirmDialog(server.getRunningSessions());
  if (!options) {
    return true;
  }
  return (await showMessageDialog(options)) === QUIT_BUTTON;
}

app.on('before-quit', (event) => {
  if (quitting || !running) {
    return;
  }
  event.preventDefault();
  if (quitPrompt) {
    return;
  }
  quitPrompt = confirmQuit(running)
    .catch(() => true)
    .then((confirmed) => {
      quitPrompt = null;
      if (!confirmed || quitting) {
        return;
      }
      quitting = true;
      void shutdownServer().finally(() => {
        app.quit();
      });
    });
});

app.on('second-instance', () => {
  focusWindowForSession();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0 && running) {
    createWindow(running);
  }
});

async function startServerOrExit(dataDir: string, staticDir: string): Promise<RunningServer | null> {
  try {
    return await startServer({
      dataDir,
      staticDir,
      isPackaged: app.isPackaged,
      sendTestNotification: sendDesktopNotification,
      chooseFolder: async () => {
        const server = running;
        const window = server && BrowserWindow.getAllWindows().find((win) =>
          appWindows.has(win) && !win.isDestroyed() && !win.webContents.isDestroyed() &&
          isAllowedNavigation(win.webContents.getURL(), server.port));
        if (!window) return null;
        openNativeDialogs += 1;
        try {
          const selected = await dialog.showOpenDialog(window, {
            title: 'Choose a workspace folder',
            message: 'Choose a Git repository, workspace folder, or parent folder containing repositories.',
            properties: ['openDirectory', 'createDirectory'],
          });
          return selected.canceled ? null : selected.filePaths[0] ?? null;
        } finally {
          openNativeDialogs -= 1;
        }
      },
    });
  } catch (err) {
    if (err instanceof ServerLockError) {
      dialog.showErrorBox('ai-orchestrator is already running', err.message);
      app.exit(1);
      return null;
    }
    throw err;
  }
}

void app.whenReady().then(async () => {
  if (!hasInstanceLock) {
    return;
  }
  const dataDir = process.env.AI_ORCHESTRATOR_DATA_DIR || app.getPath('userData');
  const staticDir = path.resolve(import.meta.dirname, '..', 'web');
  running = await startServerOrExit(dataDir, staticDir);
  if (!running) {
    return;
  }
  process.stderr.write(`ai-orchestrator: home=${running.aiHome ?? '(none)'}\n`);
  unsubscribeNotify = attachNotifications(running);
  ipcMain.handle('ai-orchestrator:open-link', async (event, href: unknown) => {
    if (running === null || !isAllowedNavigation(event.senderFrame?.url ?? '', running.port)) {
      return { ok: false, error: 'Unauthorized origin' };
    }
    if (typeof href !== 'string') {
      return { ok: false, error: 'Invalid link' };
    }
    return openSafeLink(href, {
      openExternal: (target) => shell.openExternal(target),
      openPath: (filePath) => shell.openPath(filePath),
      revealPath: (filePath) => shell.showItemInFolder(filePath),
    });
  });
  ipcMain.handle('ai-orchestrator:copy-image', (event, png: unknown) => {
    if (running === null || !isAllowedNavigation(event.senderFrame?.url ?? '', running.port)) {
      return { ok: false, error: 'Unauthorized origin' };
    }
    return writePngToClipboard(png, {
      decodeImage: (buffer) => nativeImage.createFromBuffer(buffer),
      writePng: writePngToSystemClipboard,
    });
  });
  const updaterReady = attachUpdater(running, dataDir);
  Menu.setApplicationMenu(Menu.buildFromTemplate(buildApplicationMenuTemplate({
    name: app.name,
    isPackaged: app.isPackaged,
    dispatch: dispatchMenuCommand,
    checkForUpdates: () => {
      void checkForUpdatesFromMenu(updaterReady).catch((error: unknown) => {
        process.stderr.write(`ai-orchestrator: update workflow failed: ${String(error)}\n`);
      });
    },
  })));
  createWindow(running);
});
