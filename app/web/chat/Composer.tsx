import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import type { PromptAttachmentInput, SessionStatus } from '../../shared/types.js';
import { AttachmentChips } from './AttachmentChips.js';
import {
  draftToPromptInput,
  extractFilesFromClipboard,
  extractFilesFromDrop,
  fileToDraftAttachment,
  hasDragFiles,
  revokeDraftPreviews,
  type DraftAttachment,
} from './attachments.js';
import type { AvailableCommandItem } from './timeline.js';

export type ComposerCommand = AvailableCommandItem;

export interface ComposerProps {
  sessionId: string;
  status: SessionStatus;
  commands: ComposerCommand[];
  promptQueueing: boolean;
  onSend: (text: string, attachments?: PromptAttachmentInput[]) => void;
  onCancel: () => void;
  searchFiles?: (query: string) => Promise<string[]>;
  droppedFiles?: { nonce: number; files: File[] } | null;
  inputRef?: RefObject<HTMLTextAreaElement | null>;
}

export function canCompose(status: SessionStatus, promptQueueing: boolean): boolean {
  return status !== 'starting' && status !== 'disconnected' && status !== 'error' &&
    (status !== 'running' || promptQueueing);
}

type ActiveTrigger =
  | { kind: 'slash'; start: number; end: number; query: string }
  | { kind: 'at'; start: number; end: number; query: string };

// Match a leading /command token without spaces.
const SLASH_TRIGGER_RE = /^\/([^\s]*)$/;
// Match an @file mention token at start or after whitespace.
const AT_TRIGGER_RE = /(?:^|\s)(@([^\s]*))$/;

const MAX_COMMAND_RESULTS = 20;

function detectTrigger(text: string, caret: number): ActiveTrigger | null {
  const before = text.slice(0, caret);
  const slashMatch = SLASH_TRIGGER_RE.exec(before);
  if (slashMatch) {
    return {
      kind: 'slash',
      start: 0,
      end: caret,
      query: slashMatch[1] ?? '',
    };
  }
  const atMatch = AT_TRIGGER_RE.exec(before);
  if (atMatch && atMatch[1] !== undefined) {
    const token = atMatch[1];
    return {
      kind: 'at',
      start: caret - token.length,
      end: caret,
      query: atMatch[2] ?? '',
    };
  }
  return null;
}

async function fetchSessionFiles(sessionId: string, query: string): Promise<string[]> {
  try {
    const res = await fetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/files?q=${encodeURIComponent(query)}`,
    );
    if (!res.ok) {
      return [];
    }
    const parsed: unknown = await res.json();
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

export function Composer({
  sessionId,
  status,
  commands,
  promptQueueing,
  onSend,
  onCancel,
  searchFiles,
  droppedFiles,
  inputRef,
}: ComposerProps) {
  const [value, setValue] = useState('');
  const [caret, setCaret] = useState(0);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [highlightIndex, setHighlightIndex] = useState(0);
  const [fileMatches, setFileMatches] = useState<string[]>([]);
  const [attachments, setAttachments] = useState<DraftAttachment[]>([]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const localInputRef = useRef<HTMLTextAreaElement | null>(null);
  const textareaRef = inputRef ?? localInputRef;
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const attachmentsRef = useRef<DraftAttachment[]>(attachments);
  attachmentsRef.current = attachments;
  const lastDropNonceRef = useRef<number | null>(null);
  const fileSearchSeqRef = useRef(0);

  const isRunning = status === 'running';
  const isDisabled = !canCompose(status, promptQueueing);

  const rawTrigger = useMemo(() => (isDisabled ? null : detectTrigger(value, caret)), [isDisabled, value, caret]);
  const triggerKey = rawTrigger ? `${rawTrigger.kind}:${rawTrigger.start}:${rawTrigger.query}` : null;
  const activeTrigger = triggerKey !== null && triggerKey !== dismissedKey ? rawTrigger : null;

  const filteredCommands = useMemo(() => {
    if (activeTrigger?.kind !== 'slash') {
      return [];
    }
    const q = activeTrigger.query.toLowerCase();
    return commands
      .filter(
        (cmd) =>
          !q || cmd.name.toLowerCase().includes(q) || cmd.description.toLowerCase().includes(q),
      )
      .slice(0, MAX_COMMAND_RESULTS);
  }, [activeTrigger, commands]);

  useEffect(() => {
    if (activeTrigger?.kind !== 'at') {
      setFileMatches([]);
      return;
    }
    const seq = ++fileSearchSeqRef.current;
    const query = activeTrigger.query;
    const runSearch = searchFiles ?? ((q: string) => fetchSessionFiles(sessionId, q));

    void runSearch(query).then((matches) => {
      if (fileSearchSeqRef.current === seq) {
        setFileMatches(matches);
      }
    });
  }, [activeTrigger?.kind, activeTrigger?.query, searchFiles, sessionId]);

  const optionCount =
    activeTrigger?.kind === 'slash'
      ? filteredCommands.length
      : activeTrigger?.kind === 'at'
        ? fileMatches.length
        : 0;

  const popupOpen = activeTrigger !== null && optionCount > 0;
  const popupOpenRef = useRef(popupOpen);
  popupOpenRef.current = popupOpen;

  const triggerKeyRef = useRef(triggerKey);
  triggerKeyRef.current = triggerKey;

  useEffect(() => {
    setHighlightIndex(0);
  }, [triggerKey, optionCount]);

  useEffect(() => {
    const onWindowKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.repeat) {
        return;
      }
      if (popupOpenRef.current) {
        event.preventDefault();
        setDismissedKey(triggerKeyRef.current);
        return;
      }
      if (isRunning) {
        event.preventDefault();
        onCancel();
      }
    };
    window.addEventListener('keydown', onWindowKeyDown);
    return () => {
      window.removeEventListener('keydown', onWindowKeyDown);
    };
  }, [isRunning, onCancel]);

  const applySelection = (replacement: string): void => {
    if (!activeTrigger) {
      return;
    }
    const nextValue = `${value.slice(0, activeTrigger.start)}${replacement}${value.slice(activeTrigger.end)}`;
    const nextCaret = activeTrigger.start + replacement.length;
    setValue(nextValue);
    setCaret(nextCaret);
    setDismissedKey(null);
    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
      }
    });
  };

  useEffect(() => {
    return () => {
      revokeDraftPreviews(attachmentsRef.current);
    };
  }, []);

  const addFiles = useCallback(async (files: File[]): Promise<void> => {
    if (files.length === 0) {
      return;
    }
    setAttachmentError(null);
    const added: DraftAttachment[] = [];
    const errors: string[] = [];
    for (const file of files) {
      try {
        added.push(await fileToDraftAttachment(file));
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    if (added.length > 0) {
      setAttachments((prev) => [...prev, ...added]);
    }
    if (errors.length > 0) {
      setAttachmentError(errors[0] ?? 'Failed to attach file');
    }
  }, []);

  useEffect(() => {
    if (!droppedFiles || droppedFiles.nonce === lastDropNonceRef.current) {
      return;
    }
    lastDropNonceRef.current = droppedFiles.nonce;
    if (!isDisabled) {
      void addFiles(droppedFiles.files);
    }
  }, [addFiles, droppedFiles, isDisabled]);

  const removeAttachment = (id: string): void => {
    setAttachments((prev) => {
      const target = prev.find((item) => item.id === id);
      if (target) {
        revokeDraftPreviews([target]);
      }
      return prev.filter((item) => item.id !== id);
    });
  };

  const submit = (): void => {
    if (isDisabled) {
      return;
    }
    const trimmed = value.trim();
    const currentAttachments = attachments;
    if (!trimmed && currentAttachments.length === 0) {
      return;
    }
    if (currentAttachments.length > 0) {
      onSend(trimmed, currentAttachments.map(draftToPromptInput));
      revokeDraftPreviews(currentAttachments);
      setAttachments([]);
    } else {
      onSend(trimmed);
    }
    setAttachmentError(null);
    setValue('');
    setCaret(0);
    setDismissedKey(null);
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    if (isDisabled) {
      return;
    }
    const files = extractFilesFromClipboard(event.clipboardData);
    if (files.length === 0) {
      return;
    }
    event.preventDefault();
    void addFiles(files);
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const files = event.target.files ? Array.from(event.target.files) : [];
    event.target.value = '';
    if (!isDisabled && files.length > 0) {
      void addFiles(files);
    }
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (isDisabled || !hasDragFiles(event.dataTransfer)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    setDragOver(true);
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>): void => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) {
      return;
    }
    setDragOver(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>): void => {
    setDragOver(false);
    const files = extractFilesFromDrop(event.dataTransfer);
    if (files.length === 0) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (!isDisabled) {
      void addFiles(files);
    }
  };

  const handleChange = (event: ChangeEvent<HTMLTextAreaElement>): void => {
    const nextText = event.target.value;
    const nextCaret = event.target.selectionStart ?? nextText.length;
    setValue(nextText);
    setCaret(nextCaret);
    setDismissedKey(null);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing) {
      return;
    }
    if (popupOpen && activeTrigger) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setHighlightIndex((prev) => (prev + 1) % optionCount);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setHighlightIndex((prev) => (prev - 1 + optionCount) % optionCount);
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        if (activeTrigger.kind === 'slash') {
          const picked = filteredCommands[highlightIndex];
          if (picked) {
            applySelection(`/${picked.name} `);
          }
        } else {
          const picked = fileMatches[highlightIndex];
          if (picked) {
            applySelection(`@${picked} `);
          }
        }
        return;
      }
    }

    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      submit();
    }
  };

  const placeholder =
    status === 'starting'
      ? 'Starting session...'
      : isRunning && !promptQueueing
        ? 'Waiting for response... (Esc to cancel)'
        : status === 'disconnected' || status === 'error'
          ? 'Session disconnected'
          : 'Message the coordinator... (/ commands · @ files)';

  return (
    <div className="relative mx-auto mb-[18px] w-[calc(100%-44px)] max-w-[700px] shrink-0">
      {popupOpen && activeTrigger && (
        <div
          role="listbox"
          className="absolute right-0 bottom-full left-0 z-20 mb-2 max-h-64 overflow-y-auto rounded-[12px] border border-line2 bg-panel p-1.5 shadow-xl"
        >
          {activeTrigger.kind === 'slash'
            ? filteredCommands.map((cmd, idx) => (
                <button
                  key={cmd.name}
                  type="button"
                  role="option"
                  aria-selected={idx === highlightIndex}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => applySelection(`/${cmd.name} `)}
                  className={`flex w-full items-baseline gap-2 rounded-[8px] px-2.5 py-1.5 text-left text-[12.5px] ${
                    idx === highlightIndex ? 'bg-panel2 text-text' : 'text-muted hover:bg-panel2/60 hover:text-text'
                  }`}
                >
                  <span className="shrink-0 font-mono text-text">/{cmd.name}</span>
                  {cmd.inputHint && <span className="shrink-0 font-mono text-[11px] text-dim">{cmd.inputHint}</span>}
                  <span className="min-w-0 flex-1 truncate text-[12px] text-muted">{cmd.description}</span>
                </button>
              ))
            : fileMatches.map((filePath, idx) => (
                <button
                  key={filePath}
                  type="button"
                  role="option"
                  aria-selected={idx === highlightIndex}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => applySelection(`@${filePath} `)}
                  className={`flex w-full items-center gap-2 rounded-[8px] px-2.5 py-1.5 text-left font-mono text-[12px] ${
                    idx === highlightIndex ? 'bg-panel2 text-text' : 'text-muted hover:bg-panel2/60 hover:text-text'
                  }`}
                >
                  <span className="min-w-0 flex-1 truncate">{filePath}</span>
                </button>
              ))}
        </div>
      )}

      <div
        data-testid="composer-dropzone"
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={`rounded-[14px] border px-3.5 py-3 transition-colors ${
          dragOver ? 'border-accent bg-panel2/60' : 'border-line2 bg-panel'
        }`}
      >
        <AttachmentChips
          attachments={attachments}
          error={attachmentError}
          onRemove={removeAttachment}
          onDismissError={() => setAttachmentError(null)}
        />
        <textarea
          ref={textareaRef}
          rows={2}
          value={value}
          disabled={isDisabled}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? value.length)}
          placeholder={placeholder}
          aria-label="Message the coordinator"
          className="max-h-44 w-full resize-none bg-transparent text-[14px] leading-relaxed text-text placeholder:text-dim focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
        />

        <input
          ref={fileInputRef}
          type="file"
          multiple
          data-testid="composer-file-input"
          onChange={handleFileInputChange}
          className="hidden"
        />

        <div className="mt-2 flex items-center gap-2">
          <button
            type="button"
            disabled={isDisabled}
            aria-label="Attach files"
            title="Attach files"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex h-7 w-7 items-center justify-center rounded-[7px] border border-line2 bg-panel2 text-[14px] text-muted hover:border-accent hover:text-text disabled:cursor-not-allowed disabled:opacity-45"
          >
            📎
          </button>
          {isRunning && (
            <button
              type="button"
              onClick={onCancel}
              className="inline-flex items-center gap-1.5 rounded-full border border-line2 bg-panel2 px-2.5 py-1 text-[12px] text-muted hover:text-text"
            >
              <span>Stop</span>
              <kbd className="font-mono text-[10.5px] text-dim">Esc</kbd>
            </button>
          )}
          {isRunning && promptQueueing && (
            <span className="text-[11.5px] text-dim">Queueing enabled</span>
          )}
          <span className="flex-1" />
          <button
            type="button"
            disabled={isDisabled || (value.trim().length === 0 && attachments.length === 0)}
            onClick={submit}
            className="inline-flex items-center gap-1.5 rounded-[8px] border border-line2 bg-panel2 px-3 py-1 text-[12.5px] font-medium text-text hover:border-accent disabled:cursor-not-allowed disabled:opacity-45"
          >
            <span>⏎ Send</span>
          </button>
        </div>
      </div>
    </div>
  );
}
