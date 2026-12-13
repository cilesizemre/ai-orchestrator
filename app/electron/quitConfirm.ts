import type { RunningSessionSummary } from '../server/index.js';

export const QUIT_BUTTON = 0;
export const CANCEL_BUTTON = 1;

export interface QuitConfirmDialog {
  type: 'warning';
  buttons: string[];
  defaultId: number;
  cancelId: number;
  message: string;
  detail: string;
}

function describeSession(session: RunningSessionSummary): string {
  if (session.stages.length === 0) {
    return `- ${session.title}`;
  }
  return `- ${session.title} (running stage: ${session.stages.join(', ')})`;
}

export function quitConfirmDialog(sessions: RunningSessionSummary[]): QuitConfirmDialog | null {
  if (sessions.length === 0) {
    return null;
  }
  return {
    type: 'warning',
    buttons: ['Quit', 'Cancel'],
    defaultId: CANCEL_BUTTON,
    cancelId: CANCEL_BUTTON,
    message: sessions.length === 1 ? 'A session is still running.' : `${sessions.length} sessions are still running.`,
    detail: `Quitting stops them.\n\n${sessions.map(describeSession).join('\n')}`,
  };
}
