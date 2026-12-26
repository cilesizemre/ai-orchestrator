import type {
  ActivePermissionRuleKind,
  CheckoutChoice,
  CoordinatorMode,
  LoggedEvent,
  PlanView,
  PromptAttachmentInput,
  QuotaView,
  SessionMeta,
  StageView,
  Team,
} from './types.js';

export interface SessionCreateCommand {
  type: 'session.create';
  requestId: string;
  repo: string;
  choice: CheckoutChoice;
  team: Team;
  prompt: string;
  attachments?: PromptAttachmentInput[];
}

export interface SessionOpenCommand {
  type: 'session.open';
  requestId: string;
  sessionId: string;
}

export interface SessionPromptCommand {
  type: 'session.prompt';
  requestId: string;
  sessionId: string;
  text: string;
  attachments?: PromptAttachmentInput[];
}

export interface SessionCancelCommand {
  type: 'session.cancel';
  requestId: string;
  sessionId: string;
}

export interface SessionCloseCommand {
  type: 'session.close';
  requestId: string;
  sessionId: string;
}

export interface SessionSetModeCommand {
  type: 'session.setMode';
  requestId: string;
  sessionId: string;
  mode: CoordinatorMode;
}

export interface PermissionAnswerCommand {
  type: 'permission.answer';
  requestId: string;
  sessionId: string;
  permissionId: string;
  optionId: string | null;
  alwaysAllow?: boolean;
}

export interface WorktreeMergeCommand {
  type: 'worktree.merge';
  requestId: string;
  sessionId: string;
  previewId: string;
}

export interface WorktreeRemoveCommand {
  type: 'worktree.remove';
  requestId: string;
  sessionId: string;
}

export interface SessionMarkDoneCommand {
  type: 'session.markDone';
  requestId: string;
  sessionId: string;
  removeWorktree: boolean;
  force?: boolean;
}

export interface SessionReopenCommand {
  type: 'session.reopen';
  requestId: string;
  sessionId: string;
}

export interface SessionRenameCommand {
  type: 'session.rename';
  requestId: string;
  sessionId: string;
  title: string;
}

export interface SessionDeleteCommand {
  type: 'session.delete';
  requestId: string;
  sessionId: string;
  removeWorktree: boolean;
  force?: boolean;
}

export type ClientCommand =
  | SessionCreateCommand
  | SessionOpenCommand
  | SessionPromptCommand
  | SessionCancelCommand
  | SessionCloseCommand
  | SessionSetModeCommand
  | PermissionAnswerCommand
  | WorktreeMergeCommand
  | WorktreeRemoveCommand
  | SessionMarkDoneCommand
  | SessionReopenCommand
  | SessionRenameCommand
  | SessionDeleteCommand;

export interface PermissionOptionView {
  optionId: string;
  name: string;
  kind: string;
}

export interface PermissionRulePreview {
  kind: ActivePermissionRuleKind;
  pattern: string;
  exact: boolean;
}

export interface SessionUpdatedEvent {
  type: 'session.updated';
  session: SessionMeta;
  requestId?: string;
}

export interface SessionEventEvent {
  type: 'session.event';
  sessionId: string;
  event: LoggedEvent;
}

export interface SessionLogErrorEvent {
  type: 'session.logError';
  sessionId: string;
}

export interface PermissionRequestEvent {
  type: 'permission.request';
  sessionId: string;
  permissionId: string;
  toolCall: unknown;
  options: PermissionOptionView[];
  rule?: PermissionRulePreview;
}

export interface PermissionResolvedEvent {
  type: 'permission.resolved';
  sessionId: string;
  permissionId: string;
  outcome: 'selected' | 'cancelled' | 'expired';
  optionId?: string;
  autoAllowed?: boolean;
}

export interface StageUpdatedEvent {
  type: 'stage.updated';
  sessionId: string;
  stageId: string;
  toolCallId?: string;
  historical?: true;
  stage: StageView;
}

export interface PlanUpdatedEvent {
  type: 'plan.updated';
  sessionId: string;
  plan: PlanView | null;
}

export interface QuotaUpdatedEvent {
  type: 'quota.updated';
  quota: QuotaView;
}

export interface UpdateStatusEvent {
  type: 'update.status';
  updating: boolean;
}

export type WorktreeMergeFailureReason =
  | 'dirty-worktree'
  | 'dirty-base'
  | 'wrong-branch'
  | 'merge-in-progress'
  | 'conflict'
  | 'stale-preview';

export interface WorktreeMergeFailure {
  ok: false;
  reason: WorktreeMergeFailureReason;
  files: string[];
}

export interface WorktreeMergeSummary {
  branch: string;
  base: string;
  commitCount: number;
  changedFileCount: number;
  commits: { hash: string; subject: string }[];
}

export type WorktreeMergePreview =
  | WorktreeMergeFailure
  | { ok: true; nothingToMerge: true; summary: WorktreeMergeSummary }
  | { ok: true; previewId: string; summary: WorktreeMergeSummary };

export interface WorktreeResultEvent {
  type: 'worktree.result';
  requestId?: string;
  sessionId: string;
  action: 'merge' | 'remove';
  ok: boolean;
  commit?: string;
  nothingToMerge?: true;
  reason?: WorktreeMergeFailureReason;
  files?: string[];
}

export interface SessionDeletedEvent {
  type: 'session.deleted';
  sessionId: string;
  requestId?: string;
}

export interface PromptAcceptedEvent {
  type: 'prompt.accepted';
  requestId: string;
  sessionId: string;
}

export interface CommandErrorEvent {
  type: 'command.error';
  requestId: string;
  message: string;
}

export type ServerEvent =
  | SessionUpdatedEvent
  | SessionDeletedEvent
  | SessionEventEvent
  | SessionLogErrorEvent
  | PermissionRequestEvent
  | PermissionResolvedEvent
  | StageUpdatedEvent
  | PlanUpdatedEvent
  | QuotaUpdatedEvent
  | UpdateStatusEvent
  | WorktreeResultEvent
  | PromptAcceptedEvent
  | CommandErrorEvent;
