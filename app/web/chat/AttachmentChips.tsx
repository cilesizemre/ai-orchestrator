import { formatBytes, type DraftAttachment } from './attachments.js';

export interface AttachmentChipsProps {
  attachments: DraftAttachment[];
  error: string | null;
  onRemove: (id: string) => void;
  onDismissError: () => void;
}

export function AttachmentChips({ attachments, error, onRemove, onDismissError }: AttachmentChipsProps) {
  if (attachments.length === 0 && !error) {
    return null;
  }

  return (
    <div className="mb-2 space-y-1.5">
      {error && (
        <div
          role="alert"
          data-testid="attachment-error"
          className="flex items-start justify-between gap-2 rounded-[8px] border border-err/45 bg-err/10 px-2.5 py-1.5 text-[12px] text-err"
        >
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <button type="button" onClick={onDismissError} className="shrink-0 text-[11px] underline">
            Dismiss
          </button>
        </div>
      )}

      {attachments.length > 0 && (
        <div data-testid="attachment-chips" className="flex flex-wrap gap-2">
          {attachments.map((item) => (
            <div
              key={item.id}
              data-testid="attachment-chip"
              className="flex max-w-[230px] items-center gap-2 rounded-[10px] border border-line2 bg-panel2 px-2 py-1.5 text-[12px] text-text"
            >
              {item.kind === 'image' && item.previewUrl ? (
                <img
                  src={item.previewUrl}
                  alt={item.name}
                  className="h-8 w-8 shrink-0 rounded-[6px] border border-line object-cover"
                />
              ) : (
                <span
                  aria-hidden="true"
                  className="grid h-7 w-7 shrink-0 place-items-center rounded-[6px] border border-line bg-panel text-[11px] font-semibold text-muted"
                >
                  FILE
                </span>
              )}
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium text-text">{item.name}</span>
                <span className="block text-[10.5px] text-dim">{formatBytes(item.size)}</span>
              </span>
              <button
                type="button"
                aria-label={`Remove ${item.name}`}
                onClick={() => onRemove(item.id)}
                className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[13px] text-muted hover:bg-panel hover:text-text"
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
