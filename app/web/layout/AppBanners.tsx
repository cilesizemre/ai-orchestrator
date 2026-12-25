import { useAppStore } from '../state/store.js';

export const SESSION_EXPIRED_TEXT = 'Session expired. Open the URL printed by ai-orchestrator.';

export function AppBanners() {
  const connection = useAppStore((state) => state.connection);
  const settingsBackupPath = useAppStore((state) => state.settingsBackupPath);
  const dismissSettingsBackup = useAppStore((state) => state.dismissSettingsBackup);
  const appError = useAppStore((state) => state.lastError);
  const clearError = useAppStore((state) => state.clearError);

  return (
    <>
      {connection === 'expired' && (
        <div
          role="alert"
          data-testid="session-expired-banner"
          className="border-b border-err/40 bg-err/10 px-4 py-2 text-[12.5px] text-text"
        >
          {SESSION_EXPIRED_TEXT}
        </div>
      )}
      {settingsBackupPath && (
        <div
          role="alert"
          data-testid="settings-backup-banner"
          className="flex items-start gap-3 border-b border-warn/40 bg-warn/10 px-4 py-2 text-[12.5px] text-text"
        >
          <span className="min-w-0 flex-1 break-all">
            Your settings file could not be read, so the app started with default settings. The old file is saved
            at <code className="font-mono">{settingsBackupPath}</code>.
          </span>
          <button
            type="button"
            onClick={dismissSettingsBackup}
            className="shrink-0 rounded-[8px] border border-line2 bg-panel2 px-2.5 py-0.5 text-[12px] text-muted hover:text-text"
          >
            Dismiss
          </button>
        </div>
      )}
      {appError && (
        <div
          role="alert"
          data-testid="app-error-banner"
          className="flex items-start gap-3 border-b border-err/40 bg-err/10 px-4 py-2 text-[12.5px] text-err"
        >
          <span className="min-w-0 flex-1 break-words">{appError}</span>
          <button
            type="button"
            onClick={clearError}
            className="shrink-0 rounded-[8px] border border-line2 bg-panel2 px-2.5 py-0.5 text-[12px] text-muted hover:text-text"
          >
            Dismiss
          </button>
        </div>
      )}
    </>
  );
}
