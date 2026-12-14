import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import type { Catalog } from '../../shared/catalog.js';
import type { RepoFolderSelection, RepoSetup } from '../../shared/repoSetup.js';
import type { CheckoutChoice, PreflightResult, RepoInfo, SessionProfile, SettingsPatch, Team } from '../../shared/types.js';
import { AttachmentChips } from '../chat/AttachmentChips.js';
import {
  draftToPromptInput,
  extractFilesFromClipboard,
  extractFilesFromDrop,
  fileToDraftAttachment,
  hasDragFiles,
  revokeDraftPreviews,
  type DraftAttachment,
} from '../chat/attachments.js';
import { isSettingsSaveError, useAppStore } from '../state/store.js';
import { wsClient } from '../state/wsClient.js';
import { FirstRunSetupCheck } from '../settings/SetupCheck.js';
import { settingsHash } from '../settings/settingsNavigation.js';
import { CheckoutPicker } from './CheckoutPicker.js';
import { RepoPicker } from './RepoPicker.js';
import { RepositoryOnboarding } from './RepositoryOnboarding.js';
import { SaveSessionProfileDialog } from './SaveSessionProfileDialog.js';
import { MANUAL_PROFILE, SessionSetupMenu, profileSelectionKey, type ProfileSelection } from './SessionSetupMenu.js';
import { TeamPicker } from './TeamPicker.js';
import { namedImplementerProblem, sessionProfileImplementerProblem } from './implementerSelection.js';
import { useLaunchPreview, useProfileDefaults } from './launchPreview.js';
import {
  applyProfileDefaults,
  enabledCoordinatorSubscriptions,
  normalizeTeam,
  sessionProfileCoordinatorProblem,
  teamForRepo,
} from './teamSelection.js';
import { isValidWorktreeSlug, slugBase } from '../../shared/slug.js';
import { useWorktreeSlugPreview } from './worktreeSlug.js';

export interface NewSessionProps {
  rightOpen: boolean;
  onToggleRight: () => void;
  onSessionCreated: (sessionId: string) => void;
  onTeamPreviewChange?: (team: Team | null) => void;
}

const previewSlug = slugBase;

function settingsAfterStart(team: Team | null, repo: string): SettingsPatch {
  return {
    lastRepo: repo || null,
    teamPickerFolded: true,
    ...(team ? { lastTeam: team } : {}),
    ...(team && repo ? { lastTeamByRepo: { [repo]: team } } : {}),
  };
}

function sameImplementerChain(left: Team['implementers'], right: Team['implementers'] | undefined): boolean {
  return right !== undefined && left.length === right.length && left.every((member, index) => {
    const other = right[index];
    return other && member.backend === other.backend && member.maxEffort === other.maxEffort &&
      Boolean(member.allowFixed) === Boolean(other.allowFixed) && member.subscriptionId === other.subscriptionId;
  });
}

export function NewSession({ rightOpen, onToggleRight, onSessionCreated, onTeamPreviewChange }: NewSessionProps) {
  const connection = useAppStore((state) => state.connection);
  const settings = useAppStore((state) => state.settings);
  const sessions = useAppStore((state) => state.sessions);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const clearError = useAppStore((state) => state.clearError);

  const [prompt, setPrompt] = useState('');
  const [repos, setRepos] = useState<RepoInfo[]>([]);
  const [reposLoading, setReposLoading] = useState(true);
  const [repoSetup, setRepoSetup] = useState<RepoSetup | null>(null);
  const [choosingFolder, setChoosingFolder] = useState(false);
  const [folderError, setFolderError] = useState<string | null>(null);
  const [selectedRepo, setSelectedRepo] = useState('');
  const [requestedChoice, setChoice] = useState<CheckoutChoice>({ kind: 'worktree' });
  const [slugRevision, setSlugRevision] = useState(0);
  const slugProblemId = useId();
  const worktreeHintId = useId();
  const startReasonId = useId();
  const profileProblemId = useId();
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [editedTeam, setEditedTeam] = useState<{ repo: string; profileKey: string; team: Team } | null>(null);
  const [profileSelection, setProfileSelection] = useState<ProfileSelection>(MANUAL_PROFILE);
  const [profileRevision, setProfileRevision] = useState(0);
  const [profileDraft, setProfileDraft] = useState<{
    id: string;
    coordinator: SessionProfile['coordinator'];
    implementers: Team['implementers'];
  } | null>(null);
  const [folded, setFolded] = useState<boolean>(() => settings?.teamPickerFolded ?? false);
  const [preflight, setPreflight] = useState<{ subscriptionId: string; result: PreflightResult } | null>(null);
  const [preflightNonce, setPreflightNonce] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [startReview, setStartReview] = useState<{ key: string; message: string } | null>(null);
  const [attachments, setAttachments] = useState<DraftAttachment[]>([]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const attachmentsRef = useRef<DraftAttachment[]>(attachments);
  attachmentsRef.current = attachments;

  const repoTouchedRef = useRef(false);
  const foldedTouchedRef = useRef(false);
  const pendingRequestRef = useRef<{ id: string; team: Team; repo: string } | null>(null);
  const queuedStartRef = useRef<{ key: string; team: string | null } | null>(null);
  const selectedRepoInfo = useMemo(
    () => repos.find((repo) => repo.path === selectedRepo),
    [repos, selectedRepo],
  );
  const isPlainFolder = selectedRepoInfo?.isGitRepo === false;
  const worktreeUnavailable = isPlainFolder || selectedRepoInfo?.worktreeAllowed === false;
  const gitRepos = useMemo(() => repos.filter((repo) => repo.isGitRepo !== false), [repos]);
  const choice: CheckoutChoice = worktreeUnavailable ? { kind: 'current' } : requestedChoice;
  const repoPath = selectedRepoInfo?.path ?? '';
  const rememberedTeam = useMemo(() => settings && catalog && repoPath ? teamForRepo(settings, repoPath, catalog) : null,
    [settings, catalog, repoPath]);
  const sessionProfiles = settings?.sessionProfiles;
  const selectionKey = profileSelectionKey(profileSelection);
  const sessionProfile = profileSelection.kind === 'session' && sessionProfiles && Object.hasOwn(sessionProfiles, profileSelection.id)
    ? sessionProfiles[profileSelection.id]
    : undefined;
  const currentEdit = editedTeam?.repo === repoPath && editedTeam.profileKey === selectionKey ? editedTeam.team : null;
  const profileName = profileSelection.kind === 'cli' ? profileSelection.name : '';
  const profile = useProfileDefaults(
    profileSelection.kind !== 'session' && settings && catalog ? repoPath : '',
    profileName,
    rememberedTeam?.coordinator.backend,
    profileRevision,
  );
  const profileTeam = useMemo(() => settings && catalog && rememberedTeam && profile.defaults
    ? applyProfileDefaults(rememberedTeam, profile.defaults, settings.subscriptions, catalog)
    : null, [settings, catalog, rememberedTeam, profile.defaults]);
  const desktopProblem = useMemo(() => {
    if (profileSelection.kind !== 'session' || !settings || !catalog) return null;
    if (!sessionProfile) return 'The selected session profile no longer exists.';
    const { subscriptions } = settings;
    return sessionProfileCoordinatorProblem(sessionProfile.coordinator, subscriptions, catalog) ??
      (sessionProfile.implementers && sessionProfileImplementerProblem(sessionProfile.implementers, subscriptions)) ??
      (currentEdit ? sessionProfileCoordinatorProblem(currentEdit.coordinator, subscriptions, catalog) : null) ??
      (currentEdit && !sameImplementerChain(currentEdit.implementers, sessionProfile.implementers ?? rememberedTeam?.implementers)
        ? sessionProfileImplementerProblem(currentEdit.implementers, subscriptions) : null);
  }, [profileSelection.kind, settings, catalog, sessionProfile, currentEdit, rememberedTeam]);
  const cliBlocked = profileSelection.kind === 'cli' && (Boolean(profile.error) || Boolean(profileTeam?.unavailable.length));
  const profileAccountId = profile.defaults?.coordinatorSubscriptionId;
  const repoAccountBlocked = Boolean(profileAccountId && profileTeam &&
    (profileTeam.team.coordinator.subscriptionId !== profileAccountId ||
      profileTeam.team.coordinator.backend !== profile.defaults?.coordinatorBackend));
  const selectedProfileBlocked = Boolean(desktopProblem) || cliBlocked || repoAccountBlocked || profile.blocked;
  const baseTeam = useMemo(() => {
    if (!settings || !catalog || !repoPath || profile.pending || selectedProfileBlocked) return null;
    if (profileSelection.kind !== 'session') return profileTeam?.team ?? rememberedTeam;
    if (!sessionProfile || !rememberedTeam) return null;
    return {
      coordinator: sessionProfile.coordinator,
      implementers: sessionProfile.implementers ?? rememberedTeam.implementers,
    };
  }, [settings, catalog, repoPath, profile.pending, selectedProfileBlocked, profileSelection.kind, profileTeam, rememberedTeam, sessionProfile]);
  const team = useMemo(() => {
    if (!baseTeam || !currentEdit) return baseTeam;
    return profileSelection.kind === 'session' || !settings || !catalog
      ? currentEdit
      : normalizeTeam(currentEdit, settings.subscriptions, catalog);
  }, [baseTeam, currentEdit, profileSelection.kind, settings, catalog]);
  const implementerProblem = team && settings
    ? team.implementers.flatMap((item) => namedImplementerProblem(item, settings.subscriptions) ?? []).join(' ')
    : '';
  const profileDraftProblem = profileDraft && settings && catalog
    ? sessionProfileCoordinatorProblem(profileDraft.coordinator, settings.subscriptions, catalog) ??
      sessionProfileImplementerProblem(profileDraft.implementers, settings.subscriptions)
    : null;
  let implementerSource = 'From the repository';
  if (currentEdit && !sameImplementerChain(currentEdit.implementers, baseTeam?.implementers)) {
    implementerSource = 'This session';
  } else if (sessionProfile?.implementers !== undefined) {
    implementerSource = 'From the session profile';
  } else if (profileTeam && profileTeam.team.implementers !== rememberedTeam?.implementers) {
    implementerSource = profileSelection.kind === 'cli' ? 'From the CLI profile' : 'From the repository profile';
  }
  const appliedProfileName = profile.defaults ? profileName : '';
  const launchPreview = useLaunchPreview(repoPath, appliedProfileName, implementerProblem ? null : team);
  const noCoordinatorSubscription =
    settings !== null &&
    catalog !== null &&
    enabledCoordinatorSubscriptions(settings.subscriptions, catalog).length === 0;

  useEffect(() => {
    onTeamPreviewChange?.(team);
    return () => onTeamPreviewChange?.(null);
  }, [team, onTeamPreviewChange]);

  useEffect(() => {
    if (!settings) {
      return;
    }
    if (!foldedTouchedRef.current) {
      setFolded(settings.teamPickerFolded);
    }
  }, [settings]);

  useEffect(() => {
    const controller = new AbortController();
    setReposLoading(true);

    void Promise.all([
      fetch('/api/catalog', { signal: controller.signal })
        .then(async (res) => {
          if (!res.ok) {
            const body = (await res.json().catch(() => null)) as { error?: string } | null;
            throw new Error(body?.error ?? 'Failed to load model catalog');
          }
          return (await res.json()) as Catalog;
        })
        .then((loadedCatalog) => {
          setCatalog(loadedCatalog);
          setCatalogError(null);
        })
        .catch((err: unknown) => {
          if (err instanceof Error && err.name === 'AbortError') {
            return;
          }
          setCatalogError(err instanceof Error ? err.message : 'Failed to load model catalog');
        }),
      fetch('/api/repos', { signal: controller.signal })
        .then(async (res) => {
          if (!res.ok) {
            return [] as RepoInfo[];
          }
          return (await res.json()) as RepoInfo[];
        })
        .then((loadedRepos) => {
          setRepos(loadedRepos);
          setReposLoading(false);
        })
        .catch((err: unknown) => {
          if (err instanceof Error && err.name === 'AbortError') {
            return;
          }
          setReposLoading(false);
        }),
      fetch('/api/repos/setup', { signal: controller.signal })
        .then(async (res) => {
          if (!res.ok) {
            return;
          }
          const body = (await res.json().catch(() => null)) as RepoSetup | null;
          if (body && typeof body.rootsFile === 'string' && typeof body.canChooseFolder === 'boolean') {
            setRepoSetup(body);
          }
        })
        .catch(() => {
        }),
    ]);

    return () => {
      controller.abort();
    };
  }, [connection]);

  useEffect(() => {
    if (repos.length === 0) {
      return;
    }
    if (repoTouchedRef.current && repos.some((r) => r.path === selectedRepo)) {
      return;
    }
    const preferred = settings?.lastRepo;
    if (preferred && repos.some((r) => r.path === preferred)) {
      setSelectedRepo(preferred);
      return;
    }
    if (!selectedRepo || !repos.some((r) => r.path === selectedRepo)) {
      setSelectedRepo(repos[0]?.path ?? '');
    }
  }, [repos, selectedRepo, settings?.lastRepo]);

  const coordinatorSubscriptionId = team?.coordinator.subscriptionId ?? null;
  const preflightState = preflight?.subscriptionId === coordinatorSubscriptionId ? preflight.result : null;

  useEffect(() => {
    setPreflight(null);
    if (!coordinatorSubscriptionId) {
      return;
    }
    const controller = new AbortController();

    void fetch(`/api/subscriptions/${encodeURIComponent(coordinatorSubscriptionId)}/preflight`, {
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) {
          return null;
        }
        return (await res.json()) as PreflightResult;
      })
      .then((result) => {
        if (result && !controller.signal.aborted) {
          setPreflight({ subscriptionId: coordinatorSubscriptionId, result });
        }
      })
      .catch(() => {
      });

    return () => {
      controller.abort();
    };
  }, [coordinatorSubscriptionId, preflightNonce]);

  useEffect(() => {
    return wsClient.onEvent((event) => {
      const request = pendingRequestRef.current;
      if (!request) {
        return;
      }
      if (event.type === 'session.updated' && event.requestId === request.id) {
        pendingRequestRef.current = null;
        setSubmitting(false);
        setSubmitError(null);
        void updateSettings(settingsAfterStart(request.team, request.repo));
        onSessionCreated(event.session.id);
        return;
      }
      if (event.type === 'command.error' && event.requestId === request.id) {
        pendingRequestRef.current = null;
        setSubmitting(false);
        setSubmitError(event.message);
        setSlugRevision((revision) => revision + 1);
      }
    });
  }, [onSessionCreated, updateSettings]);

  useEffect(() => {
    return () => {
      revokeDraftPreviews(attachmentsRef.current);
    };
  }, []);

  const addFiles = async (files: File[]): Promise<void> => {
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
  };

  const removeAttachment = (id: string): void => {
    setAttachments((prev) => {
      const target = prev.find((item) => item.id === id);
      if (target) {
        revokeDraftPreviews([target]);
      }
      return prev.filter((item) => item.id !== id);
    });
  };

  const slugPreview = useMemo(() => previewSlug(prompt || attachments[0]?.name || ''), [prompt, attachments]);
  const customSlug = choice.kind === 'worktree' ? choice.slug?.trim() ?? '' : '';
  const worktreeSlug = useWorktreeSlugPreview(selectedRepoInfo?.path ?? '', customSlug, slugRevision);
  const invalidSlug = Boolean(customSlug) && !isValidWorktreeSlug(customSlug);
  const suggestion = worktreeSlug?.suggestion ?? null;
  const slugOwner = suggestion ? Object.values(sessions).find((session) =>
    session.checkout.kind === 'worktree' && session.checkout.repo === selectedRepo && session.checkout.branch === `ai/${customSlug}`) : null;
  const startReason = !selectedRepoInfo ? 'Pick a repository.' : invalidSlug || suggestion ? 'Choose a different worktree name.' : null;

  const updateRepositories = (updated: RepoInfo[], addedFolder?: string): void => {
    setRepos(updated);
    let preferredRepo: RepoInfo | undefined;
    if (addedFolder) {
      const prefix = addedFolder.endsWith('/') ? addedFolder : `${addedFolder}/`;
      preferredRepo = updated.find((repo) => repo.path === addedFolder) ??
        updated.find((repo) => repo.root === addedFolder || repo.path.startsWith(prefix));
    } else {
      preferredRepo = updated.find((repo) => repo.path === settings?.lastRepo) ?? updated[0];
    }
    if (preferredRepo) {
      setSelectedRepo(preferredRepo.path);
      repoTouchedRef.current = true;
      setEditedTeam(null);
      setSubmitError(null);
      setFolderError(null);
      queuedStartRef.current = null;
    }
  };

  const handleChooseFolder = async (): Promise<void> => {
    if (choosingFolder || submitting) {
      return;
    }
    setChoosingFolder(true);
    setFolderError(null);
    try {
      const response = await fetch('/api/repos/choose-folder', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { error?: string } | null;
        throw new Error(body?.error ?? 'Could not add the workspace folder.');
      }
      const selection = await response.json() as RepoFolderSelection;
      if ('repos' in selection) {
        updateRepositories(selection.repos, selection.folder);
        const nextRoots = selection.roots;
        if (Array.isArray(nextRoots)) {
          setRepoSetup((setup) => setup ? { ...setup, roots: nextRoots } : setup);
        }
      }
    } catch (error) {
      setFolderError(error instanceof Error ? error.message : 'Could not add the workspace folder.');
    } finally {
      setChoosingFolder(false);
    }
  };

  const holdingSession = useMemo(() => {
    if (!selectedRepo || choice.kind !== 'current') {
      return null;
    }
    return (
      Object.values(sessions).find(
        (session) =>
          (session.status === 'starting' || session.status === 'running' || session.status === 'waiting') &&
          session.checkout.path === selectedRepo,
      ) ?? null
    );
  }, [choice.kind, selectedRepo, sessions]);

  const preflightBlocked = preflightState !== null && !preflightState.ok;
  const readyToStart = selectedRepoInfo !== undefined && !invalidSlug && !suggestion &&
    (prompt.trim().length > 0 || attachments.length > 0) &&
    !submitting && catalogError === null;
  const preparingTeam = repoPath !== '' && (!settings || !catalog || profile.pending);
  const canStart = readyToStart && team !== null && !preflightBlocked && !implementerProblem;
  const startKey = JSON.stringify([selectedRepo, selectionKey, profileRevision, choice, prompt, attachments.map((item) => item.id)]);

  const handleStart = (): void => {
    if (!canStart || !team || pendingRequestRef.current) {
      return;
    }
    setStartReview(null);
    const trimmedPrompt = prompt.trim();
    const choiceToSend: CheckoutChoice =
      choice.kind === 'current'
        ? { kind: 'current' }
        : choice.slug?.trim()
          ? { kind: 'worktree', slug: choice.slug.trim() }
          : { kind: 'worktree' };

    clearError();
    setSubmitError(null);
    setSubmitting(true);
    const id = wsClient.send({
      type: 'session.create',
      repo: selectedRepo,
      choice: choiceToSend,
      team,
      prompt: trimmedPrompt,
      ...(attachments.length > 0 ? { attachments: attachments.map(draftToPromptInput) } : {}),
    });
    pendingRequestRef.current = { id, team, repo: selectedRepo };
  };

  useEffect(() => {
    const queued = queuedStartRef.current;
    if (!queued) return;
    if (queued.key !== startKey || catalogError) {
      queuedStartRef.current = null;
      return;
    }
    if (preparingTeam) return;

    queuedStartRef.current = null;
    if (profile.error) {
      setStartReview({ key: startKey, message: 'Profile defaults are unavailable. Review the team, then press Enter or select Start.' });
    } else if (team && (queued.team === null ? profileTeam?.applied : queued.team !== JSON.stringify(team))) {
      setStartReview({ key: startKey, message: 'Profile defaults changed the team. Review it, then press Enter or select Start.' });
    } else {
      handleStart();
    }
  });

  const handlePromptPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    if (submitting) {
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
    if (!submitting && files.length > 0) {
      void addFiles(files);
    }
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (submitting || !hasDragFiles(event.dataTransfer)) {
      return;
    }
    event.preventDefault();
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
    if (!submitting) {
      void addFiles(files);
    }
  };

  const handlePromptKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing) {
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (profileSelection.kind === 'manual' && preparingTeam && readyToStart) {
        queuedStartRef.current = { key: startKey, team: rememberedTeam ? JSON.stringify(rememberedTeam) : null };
      } else {
        handleStart();
      }
    }
  };

  const handleTeamChange = (nextTeam: Team): void => {
    setEditedTeam({ repo: repoPath, profileKey: selectionKey, team: nextTeam });
  };

  const handleProfileChange = (selection: ProfileSelection): void => {
    queuedStartRef.current = null;
    setProfileSelection(selection);
    setProfileRevision((current) => current + 1);
    setEditedTeam(null);
    setSubmitError(null);
  };

  const handleSaveProfile = (): void => {
    const subscriptionId = team?.coordinator.subscriptionId;
    if (!team || !subscriptionId || submitting) return;
    setProfileDraft({
      id: crypto.randomUUID(),
      coordinator: { ...team.coordinator, subscriptionId },
      implementers: team.implementers.map((member) => ({ ...member })),
    });
  };

  const saveProfile = async (name: string): Promise<string | null> => {
    if (!profileDraft || !settings || !catalog) return 'The current team is unavailable.';
    if (profileDraftProblem) return profileDraftProblem;
    const { id, coordinator, implementers } = profileDraft;
    const result = await updateSettings({ sessionProfiles: { [id]: { name, coordinator, implementers } } });
    if (isSettingsSaveError(result)) return result.error;
    handleProfileChange({ kind: 'session', id });
    setProfileDraft(null);
    return null;
  };

  const handleRepoChange = (nextRepo: string): void => {
    repoTouchedRef.current = true;
    queuedStartRef.current = null;
    setSelectedRepo(nextRepo);
    setEditedTeam(null);
    setSubmitError(null);
  };

  const handleToggleFold = (): void => {
    foldedTouchedRef.current = true;
    setFolded((prev) => {
      const next = !prev;
      void updateSettings({ teamPickerFolded: next });
      return next;
    });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-win">
      <header className="flex h-[52px] shrink-0 items-center gap-2 border-b border-line px-[18px]">
        <span className="min-w-0 truncate font-semibold text-text">ai-orchestrator</span>
        <span className="flex-1" />
        <button
          type="button"
          onClick={onToggleRight}
          aria-pressed={rightOpen}
          className="inline-flex items-center gap-1.5 rounded-full border border-line px-2.5 py-1 text-[12px] text-muted hover:text-text"
        >
          <span
            data-testid="summary-status-dot"
            className="h-2 w-2 rounded-full bg-dim"
            aria-hidden="true"
          />
          <span>Summary</span>
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-8">
        <div className="mx-auto flex w-full max-w-[760px] flex-col items-center gap-4">
          <h1 className="m-0 text-[26px] font-semibold tracking-[-0.01em] text-text">
            What should we do?
          </h1>

          {catalogError && (
            <div
              data-testid="catalog-error"
              className="w-full rounded-[12px] border border-err/45 bg-err/10 px-4 py-3 text-[13px] text-err"
            >
              {catalogError}
            </div>
          )}

          {preflightState && !preflightState.ok && (
            <div
              data-testid="preflight-error"
              className="flex w-full flex-wrap items-center gap-3 rounded-[12px] border border-warn/45 bg-warn/10 px-4 py-3 text-[13px] text-text"
            >
              <div className="min-w-0 flex-1">
                <div className="font-medium text-warn">{preflightState.problem}</div>
                <div className="mt-0.5 text-[12px] text-muted">
                  Fix: <code className="break-all rounded bg-panel2 px-1.5 py-0.5 font-mono text-text">{preflightState.fix}</code>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setPreflightNonce((n) => n + 1)}
                className="shrink-0 rounded-[8px] border border-line2 bg-panel2 px-2.5 py-1 text-[12px] font-medium text-text hover:border-accent"
              >
                Check again
              </button>
            </div>
          )}

          <div
            data-testid="new-session-dropzone"
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            className={`w-full rounded-[16px] border px-4 pt-3.5 pb-3 shadow-lg transition-colors ${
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
              rows={2}
              autoFocus
              aria-label="What should we do?"
              placeholder="Describe the task..."
              value={prompt}
              disabled={submitting}
              onChange={(event) => setPrompt(event.target.value)}
              onKeyDown={handlePromptKeyDown}
              onPaste={handlePromptPaste}
              className="min-h-[52px] w-full resize-none bg-transparent text-[15px] leading-relaxed text-text placeholder:text-dim focus:outline-none disabled:opacity-60"
            />

            <input
              ref={fileInputRef}
              type="file"
              multiple
              data-testid="new-session-file-input"
              onChange={handleFileInputChange}
              className="hidden"
            />

            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={submitting}
                aria-label="Attach files"
                title="Attach files"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex h-7 w-7 items-center justify-center rounded-[7px] border border-line2 bg-panel2 text-[14px] text-muted hover:border-accent hover:text-text disabled:cursor-not-allowed disabled:opacity-45"
              >
                📎
              </button>
              <RepoPicker
                repos={repos}
                value={selectedRepo}
                loading={reposLoading}
                canChooseFolder={repoSetup?.canChooseFolder}
                choosingFolder={choosingFolder}
                onChange={handleRepoChange}
                onChooseFolder={() => void handleChooseFolder()}
              />
              <CheckoutPicker
                value={choice}
                currentBranch={selectedRepoInfo?.branch}
                isPlainFolder={isPlainFolder}
                worktreeHintId={worktreeUnavailable ? worktreeHintId : undefined}
                slugPreview={slugPreview}
                slugProblemId={invalidSlug || suggestion ? slugProblemId : undefined}
                onChange={(nextChoice) => {
                  setChoice(nextChoice);
                  setSubmitError(null);
                }}
              />
              <span className="flex-1" />
              <button
                type="button"
                disabled={!canStart}
                title={startReason ?? undefined}
                aria-describedby={startReason ? startReasonId : (selectedProfileBlocked || implementerProblem) ? profileProblemId : undefined}
                onClick={handleStart}
                className="inline-flex items-center gap-1.5 rounded-[8px] bg-accent px-3.5 py-1.5 text-[12.5px] font-semibold text-[#0b0e18] transition-opacity hover:opacity-95 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <span>{submitting ? 'Starting...' : '⏎ Start'}</span>
              </button>
            </div>
            {worktreeUnavailable && (
              <p id={worktreeHintId} className="mt-2 text-[12px] text-muted">
                {isPlainFolder
                  ? 'This folder is not a Git repository. The coordinator can work here, but Git worktrees and implementer stages require a Git repository.'
                  : 'To enable new worktrees, add the worktree folder or its parent to your allowed workspace roots.'}
              </p>
            )}
            {folderError && <p role="alert" className="mt-2 text-[12px] text-err">{folderError}</p>}
            {startReason && <p id={startReasonId} className="mt-2 text-[12px] text-muted">{startReason}</p>}
            {invalidSlug && (
              <p id={slugProblemId} role="status" className="mt-2 text-[12px] text-warn">
                Use up to 64 lowercase letters, numbers or hyphens. Start and end with a letter or number.
              </p>
            )}
            {worktreeSlug && suggestion && (
              <div id={slugProblemId} className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px]">
                <p role="status" className="break-all text-warn">
                  <code>{worktreeSlug.path}</code> {slugOwner ? `is used by ${slugOwner.title || 'another session'}.` : 'is already in use.'}
                </p>
                {slugOwner && (
                  <button type="button" className="text-accent hover:underline" onClick={() => onSessionCreated(slugOwner.id)}>Open session</button>
                )}
                <button
                  type="button"
                  className="text-accent hover:underline"
                  onClick={() => {
                    setChoice({ kind: 'worktree', slug: suggestion });
                    setSubmitError(null);
                  }}
                >
                  Use {suggestion}
                </button>
              </div>
            )}
            {startReview?.key === startKey && <p role="status" className="mt-2 text-[12px] text-warn">{startReview.message}</p>}
          </div>

          {!reposLoading && repos.length === 0 && <RepositoryOnboarding onRepositories={updateRepositories} />}

          {submitError && (
            <div
              data-testid="new-session-error"
              className="flex w-full flex-wrap items-center justify-between gap-2 rounded-[10px] border border-err/45 bg-err/10 px-3.5 py-2.5 text-[12.5px] text-err"
            >
              <span className="min-w-0 flex-1 break-words">{submitError}</span>
              {holdingSession && (
                <button
                  type="button"
                  onClick={() => onSessionCreated(holdingSession.id)}
                  className="shrink-0 rounded-[7px] border border-err/40 bg-panel2 px-2.5 py-1 text-[12px] font-medium text-text hover:border-accent"
                >
                  Open session
                </button>
              )}
            </div>
          )}

          {noCoordinatorSubscription && (
            <div
              data-testid="no-coordinator-subscription"
              className="w-full rounded-[10px] border border-warn/45 bg-warn/10 px-3.5 py-2.5 text-[12.5px] text-warn"
            >
              No enabled coordinator subscription. Add one in Settings.
            </div>
          )}

          <FirstRunSetupCheck repo={isPlainFolder ? '' : selectedRepo} hasRepos={gitRepos.length > 0} reposLoading={reposLoading} team={team} />

          {repoPath && (
            <section aria-label="Session setup" className="w-full rounded-[12px] border border-line2 bg-panel">
              <SessionSetupMenu
                key={repoPath}
                repo={repoPath}
                selection={profileSelection}
                sessionProfiles={sessionProfiles ?? {}}
                subscriptions={settings?.subscriptions ?? []}
                onSelect={handleProfileChange}
                disabled={submitting || !settings}
                problemId={(selectedProfileBlocked || implementerProblem) ? profileProblemId : undefined}
              />
              <div className="border-t border-line">
                {(desktopProblem || implementerProblem || profile.pending || profile.error || profileTeam?.applied || Boolean(profileTeam?.unavailable.length)) && (
                  <div id={profileProblemId} className="space-y-1 px-3.5 py-2 text-[12px] text-muted" role="status">
                    {desktopProblem && (
                      <p className="m-0 break-words text-warn">
                        {desktopProblem}{' '}
                        <a href={settingsHash('session-profiles')} className="underline underline-offset-2">Open Session Profiles</a>
                        {' '}or choose another profile or Manual.
                      </p>
                    )}
                    {implementerProblem && (
                      <p className="m-0 break-words text-warn">
                        {implementerProblem}{' '}
                        <a href={settingsHash('subscriptions')} className="underline underline-offset-2">Open Subscriptions</a>
                      </p>
                    )}
                    {profile.pending && <p className="m-0">Loading profile defaults…</p>}
                    {profile.error && <p className="m-0 whitespace-pre-wrap break-words text-warn">Profile defaults unavailable. {profile.error}</p>}
                    {profileTeam?.applied && !cliBlocked && <p className="m-0">Team defaults from profile{appliedProfileName ? ` ${appliedProfileName}` : ''}</p>}
                    {profileTeam?.unavailable.map((message) => <p key={message} className="m-0 text-warn">{message}</p>)}
                    {(repoAccountBlocked || profile.blocked) && (
                      <p className="m-0 text-warn">
                        <a href={settingsHash('subscriptions')} className="underline underline-offset-2">Open Subscriptions</a>
                        {' '}to check the profile account, or edit the profile.
                      </p>
                    )}
                    {cliBlocked && <p className="m-0 text-warn">Choose another profile or Manual.</p>}
                  </div>
                )}
                {catalog && settings && team && (
                  <TeamPicker
                    embedded
                    implementerSource={implementerSource}
                    catalog={catalog}
                    subscriptions={settings.subscriptions}
                    team={team}
                    onChange={handleTeamChange}
                    onSaveProfile={handleSaveProfile}
                    saveProfileDisabled={submitting || !team.coordinator.subscriptionId || Boolean(implementerProblem)}
                    folded={folded}
                    onToggleFold={handleToggleFold}
                    profile={appliedProfileName}
                    preview={launchPreview.preview}
                    previewError={launchPreview.error}
                    previewPending={launchPreview.pending}
                  />
                )}
              </div>
            </section>
          )}
        </div>
      </div>
      {profileDraft && (
        <SaveSessionProfileDialog
          problem={profileDraftProblem}
          onSave={saveProfile}
          onClose={() => setProfileDraft(null)}
        />
      )}
    </div>
  );
}
