import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import type { SessionProfile, Subscription } from '../../shared/types.js';
import { settingsHash } from '../settings/settingsNavigation.js';
import { useCliProfileNames } from './launchPreview.js';

export type ProfileSelection =
  | { kind: 'manual' }
  | { kind: 'session'; id: string }
  | { kind: 'cli'; name: string };

export const MANUAL_PROFILE: ProfileSelection = { kind: 'manual' };

export function profileSelectionKey(selection: ProfileSelection): string {
  if (selection.kind === 'manual') return 'manual';
  return selection.kind === 'session' ? `session:${selection.id}` : `cli:${selection.name}`;
}

interface SessionSetupMenuProps {
  repo: string;
  selection: ProfileSelection;
  sessionProfiles: Record<string, SessionProfile>;
  subscriptions: Subscription[];
  onSelect: (selection: ProfileSelection) => void;
  disabled: boolean;
  problemId?: string;
}

export function SessionSetupMenu({
  repo, selection, sessionProfiles, subscriptions, onSelect, disabled, problemId,
}: SessionSetupMenuProps) {
  const menuId = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const initialFocus = useRef<'first' | 'last' | null>(null);
  const [open, setOpen] = useState(false);
  const cli = useCliProfileNames(open ? repo : '');
  const selectedKey = profileSelectionKey(selection);
  const selectedProfile = selection.kind === 'session' && Object.hasOwn(sessionProfiles, selection.id)
    ? sessionProfiles[selection.id]
    : undefined;
  const selectedName = selection.kind === 'manual'
    ? 'Manual'
    : selection.kind === 'cli' ? selection.name : selectedProfile?.name ?? 'Unavailable profile';
  const options = () => Array.from(root.current?.querySelectorAll<HTMLButtonElement>('[data-profile-option]') ?? []);

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent): void => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    const closeWhenFocusLeaves = (event: FocusEvent): void => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('focusin', closeWhenFocusLeaves);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('focusin', closeWhenFocusLeaves);
    };
  }, [open]);

  useEffect(() => {
    if (!open || !initialFocus.current) return;
    const buttons = options();
    const target = initialFocus.current === 'first' ? buttons[0] : buttons.at(-1);
    target?.focus();
    initialFocus.current = null;
  }, [open]);

  const closeAndFocus = (): void => {
    setOpen(false);
    trigger.current?.focus();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (disabled) return;
    const { key } = event;
    if (key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      closeAndFocus();
      return;
    }
    if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return;
    if (!open) {
      if (key === 'ArrowDown' || key === 'ArrowUp') {
        event.preventDefault();
        initialFocus.current = key === 'ArrowDown' ? 'first' : 'last';
        setOpen(true);
      }
      return;
    }
    const buttons = options();
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const last = buttons.length - 1;
    const index = key === 'Home' ? 0 : key === 'End' ? last :
      key === 'ArrowDown' ? (current + 1) % buttons.length : current <= 0 ? last : current - 1;
    event.preventDefault();
    buttons[index]?.focus();
  };

  const option = (value: ProfileSelection, name: string, detail?: string) => {
    const key = profileSelectionKey(value);
    const selected = key === selectedKey;
    return (
      <button
        key={key}
        type="button"
        data-profile-option=""
        aria-pressed={selected}
        onClick={() => { onSelect(value); closeAndFocus(); }}
        className={`flex w-full flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 rounded-[7px] px-2.5 py-1.5 text-left text-[13px] text-text outline-offset-[-2px] hover:bg-panel2 focus-visible:outline-2 focus-visible:outline-accent ${selected ? 'bg-accent/15' : ''}`}
      >
        <span className={`min-w-0 [overflow-wrap:anywhere] ${selected ? 'font-semibold' : 'font-medium'}`}>{name}</span>
        {detail && <span className="min-w-0 text-[11.5px] text-muted [overflow-wrap:anywhere]">{detail}</span>}
      </button>
    );
  };
  const desktopEntries = Object.entries(sessionProfiles);

  return (
    <div ref={root} onKeyDown={handleKeyDown} className="relative">
      <button
        ref={trigger}
        type="button"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-describedby={problemId}
        disabled={disabled}
        onClick={() => setOpen((current) => !current)}
        className="flex min-h-11 w-full items-center justify-between gap-3 rounded-t-[12px] px-3.5 py-2 text-left text-[12.5px] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50"
      >
        <span className="shrink-0 font-semibold text-text">Session profile</span>
        <span className="flex min-w-0 items-center gap-2 font-semibold text-accent">
          <span className="truncate">{selectedName}</span>
          {selection.kind === 'cli' && <span className="shrink-0 text-[11px] font-medium text-muted">CLI profile</span>}
          <span aria-hidden="true" className="shrink-0 text-muted">{open ? '⌃' : '⌄'}</span>
        </span>
      </button>
      {open && (
        <div
          id={menuId}
          className="absolute inset-x-2.5 top-full z-20 ml-auto max-h-[300px] max-w-[360px] overflow-y-auto rounded-[10px] border border-line2 bg-panel p-1 shadow-xl"
        >
          {option(MANUAL_PROFILE, 'Manual', 'Repository defaults')}
          <div role="group" aria-label="Session Profiles" className="mt-1 border-t border-line pt-1">
            <p className="m-0 px-2.5 py-1 text-[11.5px] font-medium text-muted">Session Profiles</p>
            {desktopEntries.map(([id, profile]) => {
              const subscription = subscriptions.find((entry) => entry.id === profile.coordinator.subscriptionId);
              const detail = `${subscription?.name ?? 'Unavailable subscription'} · ${profile.coordinator.model}`;
              return option({ kind: 'session', id }, profile.name, detail);
            })}
            {desktopEntries.length === 0 && (
              <a href={settingsHash('session-profiles')} className="inline-block rounded px-2.5 py-1.5 text-[12px] text-accent hover:underline">Manage Session Profiles</a>
            )}
          </div>
          <div role="group" aria-label="CLI Profiles" className="mt-1 border-t border-line pt-1">
            <p className="m-0 px-2.5 py-1 text-[11.5px] font-medium text-muted">CLI Profiles</p>
            {cli.pending && <p role="status" className="m-0 px-2.5 py-1.5 text-[12px] text-muted">Loading CLI profiles…</p>}
            {cli.error && <p role="status" className="m-0 break-words px-2.5 py-1.5 text-[12px] text-warn">CLI profiles unavailable. {cli.error}</p>}
            {!cli.pending && !cli.error && cli.names.length === 0 && (
              <p className="m-0 px-2.5 py-1.5 text-[12px] text-muted">No CLI profiles found.</p>
            )}
            {cli.names.map((name) => option({ kind: 'cli', name }, name))}
          </div>
        </div>
      )}
    </div>
  );
}
