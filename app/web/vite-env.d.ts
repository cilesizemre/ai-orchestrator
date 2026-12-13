/// <reference types="vite/client" />

interface Window {
  aiOrchestrator?: {
    getPathForFile(file: File): string;
    openLink?(href: string): Promise<{ ok: boolean; error?: string }>;
    onMenuCommand?(listener: (command: import('../shared/menuCommands.js').MenuCommand) => void): () => void;
    copyImage?(png: Uint8Array): Promise<{ ok: boolean; error?: string }>;
  };
}
