import { describe, expect, it } from 'vitest';
import { CANCEL_BUTTON, QUIT_BUTTON, quitConfirmDialog } from '../../electron/quitConfirm.js';

describe('quitConfirmDialog', () => {
  it('asks nothing when no session is running', () => {
    expect(quitConfirmDialog([])).toBeNull();
  });

  it('names each running session and its running stages, with Cancel as the default', () => {
    const dialog = quitConfirmDialog([
      { title: 'Fix login', stages: ['Stage 1: parser', 'Stage 2: tests'] },
      { title: 'Docs pass', stages: [] },
    ]);

    expect(dialog).not.toBeNull();
    expect(dialog!.buttons[QUIT_BUTTON]).toBe('Quit');
    expect(dialog!.buttons[CANCEL_BUTTON]).toBe('Cancel');
    expect(dialog!.defaultId).toBe(CANCEL_BUTTON);
    expect(dialog!.cancelId).toBe(CANCEL_BUTTON);
    expect(dialog!.message).toBe('2 sessions are still running.');
    expect(dialog!.detail).toBe(
      'Quitting stops them.\n\n- Fix login (running stage: Stage 1: parser, Stage 2: tests)\n- Docs pass',
    );
  });

  it('uses a singular message for one session', () => {
    expect(quitConfirmDialog([{ title: 'Only one', stages: [] }])!.message).toBe('A session is still running.');
  });
});
