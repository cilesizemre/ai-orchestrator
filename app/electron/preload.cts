import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import type { MenuCommand } from '../shared/menuCommands.js';

contextBridge.exposeInMainWorld('aiOrchestrator', {
  getPathForFile(file: File): string {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },
  openLink(href: string): Promise<{ ok: boolean; error?: string }> {
    return ipcRenderer.invoke('ai-orchestrator:open-link', href);
  },
  onMenuCommand(listener: (command: MenuCommand) => void): () => void {
    const handler = (_event: IpcRendererEvent, command: MenuCommand): void => listener(command);
    ipcRenderer.on('ai-orchestrator:menu-command', handler);
    return () => {
      ipcRenderer.removeListener('ai-orchestrator:menu-command', handler);
    };
  },
  copyImage(png: Uint8Array): Promise<{ ok: boolean; error?: string }> {
    return ipcRenderer.invoke('ai-orchestrator:copy-image', png);
  },
});
