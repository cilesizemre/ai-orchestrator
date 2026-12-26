import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_ATTACHMENT_BYTES } from '../../shared/attachmentLimits.js';
import { canCompose, Composer, type ComposerCommand } from '../../web/chat/Composer.js';
import { DiffView } from '../../web/diff/DiffView.js';
import { RenameSessionDialog } from '../../web/sidebar/RenameSessionDialog.js';
import { useAppStore } from '../../web/state/store.js';
import { wsClient } from '../../web/state/wsClient.js';

const COMMANDS: ComposerCommand[] = [
  { name: 'ai-impl', description: 'Delegate stages through impl', inputHint: null },
  { name: 'plan', description: 'Create an implementation plan', inputHint: '[goal]' },
  { name: 'review', description: 'Review the current diff', inputHint: null },
];

afterEach(() => {
  cleanup();
  useAppStore.setState(useAppStore.getInitialState(), true);
  vi.restoreAllMocks();
});

function serverEvent(event: Parameters<ReturnType<typeof useAppStore.getState>['handleServerEvent']>[0]): void {
  act(() => useAppStore.getState().handleServerEvent(event));
}

describe('Composer', () => {
  it('sends on Enter and keeps the draft until the server accepts the prompt', () => {
    const send = vi.spyOn(wsClient, 'send').mockReturnValue('prompt-1');
    render(
      <Composer
        sessionId="sess-1"
        status="idle"
        commands={COMMANDS}
        promptQueueing={false}
        onCancel={vi.fn()}
      />,
    );

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Hello coordinator' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'session.prompt', sessionId: 'sess-1', text: 'Hello coordinator' });
    expect(textarea.value).toBe('Hello coordinator');
    expect(textarea.readOnly).toBe(true);
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(send).toHaveBeenCalledTimes(1);

    serverEvent({ type: 'prompt.accepted', requestId: 'prompt-1', sessionId: 'sess-1' });
    expect(textarea.value).toBe('');
    expect(textarea.readOnly).toBe(false);
  });

  it('keeps a rejected draft and stores the error for its session only', () => {
    vi.spyOn(wsClient, 'send').mockReturnValue('prompt-1');
    render(
      <Composer sessionId="sess-1" status="idle" commands={COMMANDS} promptQueueing={false} onCancel={vi.fn()} />,
    );

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Retry me' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    serverEvent({ type: 'command.error', requestId: 'prompt-1', message: 'Checkout is already in use' });

    expect(textarea.value).toBe('Retry me');
    expect(textarea.readOnly).toBe(false);
    expect(useAppStore.getState().errorByView).toEqual({ 'sess-1': 'Checkout is already in use' });
    expect(useAppStore.getState().lastError).toBeNull();
  });

  it('routes an error that arrives after the accept to the session', () => {
    vi.spyOn(wsClient, 'send').mockReturnValue('prompt-1');
    render(
      <Composer sessionId="sess-1" status="idle" commands={COMMANDS} promptQueueing={false} onCancel={vi.fn()} />,
    );

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Run it' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    serverEvent({ type: 'prompt.accepted', requestId: 'prompt-1', sessionId: 'sess-1' });
    serverEvent({ type: 'command.error', requestId: 'prompt-1', message: 'The coordinator stopped' });

    expect(textarea.value).toBe('');
    expect(useAppStore.getState().errorByView['sess-1']).toBe('The coordinator stopped');
  });

  it('keeps drafts per session across remounts', () => {
    const { unmount } = render(
      <Composer sessionId="sess-1" status="idle" commands={COMMANDS} promptQueueing={false} onCancel={vi.fn()} />,
    );
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Half written' } });
    unmount();

    const { unmount: unmountOther } = render(
      <Composer sessionId="sess-2" status="idle" commands={COMMANDS} promptQueueing={false} onCancel={vi.fn()} />,
    );
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
    unmountOther();

    render(
      <Composer sessionId="sess-1" status="idle" commands={COMMANDS} promptQueueing={false} onCancel={vi.fn()} />,
    );
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Half written');
  });

  it('blocks sending while a permission is waiting unless prompts can be queued', () => {
    expect(canCompose('waiting', false)).toBe(false);
    expect(canCompose('waiting', true)).toBe(true);
    render(
      <Composer sessionId="sess-1" status="waiting" commands={COMMANDS} promptQueueing={false} onCancel={vi.fn()} />,
    );
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(true);
  });

  it('lets Escape close an open diff before it stops the running turn', () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ stageId: 'st-1', raw: '', files: [] }));
    const onCancel = vi.fn();
    const onCloseDiff = vi.fn();
    const composer = (status: 'idle' | 'running') => (
      <Composer sessionId="sess-1" status={status} commands={COMMANDS} promptQueueing={false} onCancel={onCancel} />
    );
    const { rerender } = render(<>{composer('idle')}<DiffView stageId="st-1" onClose={onCloseDiff} /></>);
    rerender(<>{composer('running')}<DiffView stageId="st-1" onClose={onCloseDiff} /></>);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onCloseDiff).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();

    rerender(composer('running'));
    fireEvent.keyDown(window, { key: 'Escape', repeat: true });
    expect(onCancel).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('lets Escape close a modal dialog without stopping the running turn', () => {
    const onCancel = vi.fn();
    const onCloseDialog = vi.fn();
    const renamed = {
      id: 'sess-1', title: 'Old title', repo: '/repo', checkout: { kind: 'current' as const, path: '/repo', branch: 'main' },
      team: { coordinator: { backend: 'claude' as const, model: 'opus', effort: 'high' as const, mode: 'auto' as const }, implementers: [] },
      mode: 'auto' as const, acpSessionId: 'acp-1', status: 'running' as const,
      createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z', doneAt: null,
    };
    render(<>
      <Composer sessionId="sess-1" status="running" commands={COMMANDS} promptQueueing={false} onCancel={onCancel} />
      <RenameSessionDialog session={renamed} onClose={onCloseDialog} />
    </>);

    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Session title' }), { key: 'Escape' });
    expect(onCloseDialog).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('allows newline on Shift+Enter without sending', () => {
    const onCancel = vi.fn();
    const send = vi.spyOn(wsClient, 'send');
    render(
      <Composer
        sessionId="sess-1"
        status="idle"
        commands={COMMANDS}
        promptQueueing={false}
        onCancel={onCancel}
      />,
    );

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Line 1' } });
    const notPrevented = fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true });

    expect(send).not.toHaveBeenCalled();
    expect(notPrevented).toBe(true);
    expect(textarea.value).toBe('Line 1');
  });

  it('sends cancel on Escape while running and disables input unless promptQueueing is true', () => {
    const onCancel = vi.fn();
    const { rerender } = render(
      <Composer
        sessionId="sess-1"
        status="running"
        commands={COMMANDS}
        promptQueueing={false}
        onCancel={onCancel}
      />,
    );

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(true);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);

    rerender(
      <Composer
        sessionId="sess-1"
        status="running"
        commands={COMMANDS}
        promptQueueing={true}
        onCancel={onCancel}
      />,
    );

    expect(textarea.disabled).toBe(false);
    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(2);
  });

  it('lists and filters slash commands when typing /', () => {
    const onCancel = vi.fn();
    const send = vi.spyOn(wsClient, 'send');
    render(
      <Composer
        sessionId="sess-1"
        status="idle"
        commands={COMMANDS}
        promptQueueing={false}
        onCancel={onCancel}
      />,
    );

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '/', selectionStart: 1 } });

    expect(screen.getByText('/ai-impl')).toBeTruthy();
    expect(screen.getByText('/plan')).toBeTruthy();
    expect(screen.getByText('/review')).toBeTruthy();

    fireEvent.change(textarea, { target: { value: '/pl', selectionStart: 3 } });
    expect(screen.getByText('/plan')).toBeTruthy();
    expect(screen.queryByText('/review')).toBeNull();

    fireEvent.click(screen.getByText('/plan'));
    expect(textarea.value).toBe('/plan ');
    expect(send).not.toHaveBeenCalled();
  });

  it('opens file matches when typing @ and inserts selected path', async () => {
    const onCancel = vi.fn();
    const searchFiles = vi.fn(async (q: string) =>
      ['app/web/chat/Composer.tsx', 'app/web/chat/ChatView.tsx'].filter((f) =>
        f.toLowerCase().includes(q.toLowerCase()),
      ),
    );

    render(
      <Composer
        sessionId="sess-1"
        status="idle"
        commands={COMMANDS}
        promptQueueing={false}
        onCancel={onCancel}
        searchFiles={searchFiles}
      />,
    );

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Inspect @comp', selectionStart: 13 } });

    await waitFor(() => {
      expect(screen.getByText('app/web/chat/Composer.tsx')).toBeTruthy();
    });

    fireEvent.click(screen.getByText('app/web/chat/Composer.tsx'));
    expect(textarea.value).toBe('Inspect @app/web/chat/Composer.tsx ');
  });

  it('attaches an image from clipboard paste, removes chips, and sends text with attachments', async () => {
    render(
      <Composer
        sessionId="sess-1"
        status="idle"
        commands={COMMANDS}
        promptQueueing={false}
        onCancel={vi.fn()}
      />,
    );
    const send = vi.spyOn(wsClient, 'send').mockReturnValue('prompt-1');

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], 'screen.png', { type: 'image/png' });
    fireEvent.paste(textarea, {
      clipboardData: {
        items: [{ kind: 'file', getAsFile: () => pngFile }],
        files: [pngFile],
      },
    });

    await waitFor(() => {
      expect(screen.getByText('screen.png')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Remove screen.png' }));
    expect(screen.queryByText('screen.png')).toBeNull();

    fireEvent.paste(textarea, {
      clipboardData: {
        items: [{ kind: 'file', getAsFile: () => pngFile }],
        files: [pngFile],
      },
    });
    await waitFor(() => {
      expect(screen.getByText('screen.png')).toBeTruthy();
    });

    fireEvent.change(textarea, { target: { value: 'Describe this screenshot' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(send).toHaveBeenCalledExactlyOnceWith({
      type: 'session.prompt',
      sessionId: 'sess-1',
      text: 'Describe this screenshot',
      attachments: [expect.objectContaining({ name: 'screen.png', mimeType: 'image/png', size: 4 })],
    });
    expect(screen.getByText('screen.png')).toBeTruthy();
    serverEvent({ type: 'prompt.accepted', requestId: 'prompt-1', sessionId: 'sess-1' });
    expect(screen.queryByText('screen.png')).toBeNull();
  });

  it('attaches copied files on paste, keeps pasted plain text as text, and supports drop and file picker', async () => {
    render(
      <Composer
        sessionId="sess-1"
        status="idle"
        commands={COMMANDS}
        promptQueueing={false}
        onCancel={vi.fn()}
      />,
    );

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.paste(textarea, {
      clipboardData: {
        items: [{ kind: 'string', getAsFile: () => null }],
        files: [],
      },
    });
    expect(screen.queryByTestId('attachment-chips')).toBeNull();

    const pastedFile = new File(['console.log(1)\n'], 'notes.txt', { type: 'text/plain' });
    fireEvent.paste(textarea, {
      clipboardData: {
        items: [{ kind: 'file', getAsFile: () => pastedFile }],
        files: [pastedFile],
      },
    });
    await waitFor(() => {
      expect(screen.getByText('notes.txt')).toBeTruthy();
    });

    const dropFile = new File(['data'], 'report.json', { type: 'application/json' });
    fireEvent.drop(screen.getByTestId('composer-dropzone'), {
      dataTransfer: {
        types: ['Files'],
        files: [dropFile],
      },
    });
    await waitFor(() => {
      expect(screen.getByText('report.json')).toBeTruthy();
    });

    const pickedA = new File(['a'], 'a.md', { type: 'text/markdown' });
    const pickedB = new File(['b'], 'b.ts', { type: 'text/typescript' });
    fireEvent.change(screen.getByTestId('composer-file-input'), {
      target: { files: [pickedA, pickedB] },
    });
    await waitFor(() => {
      expect(screen.getByText('a.md')).toBeTruthy();
      expect(screen.getByText('b.ts')).toBeTruthy();
    });
    expect(screen.getAllByTestId('attachment-chip')).toHaveLength(4);
  });

  function fileOfSize(name: string, type: string, size: number): File {
    const file = new File(['x'], name, { type });
    Object.defineProperty(file, 'size', { value: size });
    return file;
  }

  function pickFiles(files: File[]): void {
    fireEvent.change(screen.getByTestId('composer-file-input'), { target: { files } });
  }

  it('refuses a file over the size limit at once without reading it', async () => {
    render(<Composer sessionId="sess-1" status="idle" commands={COMMANDS} promptQueueing={false} onCancel={vi.fn()} />);
    const big = fileOfSize('video.mov', 'video/quicktime', MAX_ATTACHMENT_BYTES + 1);
    const read = vi.spyOn(big, 'arrayBuffer');

    pickFiles([big]);

    await waitFor(() => {
      const errorText = screen.getByText('Attachment "video.mov" is 50.0 MB. Files over 50.0 MB cannot be attached.');
      expect(errorText.className).not.toContain('truncate');
      expect(errorText.className).toContain('break-words');
    });
    expect(read).not.toHaveBeenCalled();
    expect(screen.queryByTestId('attachment-chip')).toBeNull();
  });

  it('refuses an upload that would take the files in one message over the size limit', async () => {
    render(<Composer sessionId="sess-1" status="idle" commands={COMMANDS} promptQueueing={false} onCancel={vi.fn()} />);
    const half = Math.floor(MAX_ATTACHMENT_BYTES / 2) + 1;

    pickFiles([fileOfSize('first.bin', 'application/octet-stream', half)]);
    await waitFor(() => {
      expect(screen.getByText('first.bin')).toBeTruthy();
    });
    pickFiles([fileOfSize('second.bin', 'application/octet-stream', half)]);

    await waitFor(() => {
      expect(
        screen.getByText('"second.bin" was not attached. Uploaded files in one message must total 50.0 MB or less.'),
      ).toBeTruthy();
    });
    expect(screen.getAllByTestId('attachment-chip')).toHaveLength(1);
  });

  it('sends an image that has a path on disk by path only', async () => {
    const originalBridge = window.aiOrchestrator;
    window.aiOrchestrator = { getPathForFile: () => '/Users/example/shot.png' };
    try {
      render(<Composer sessionId="sess-1" status="idle" commands={COMMANDS} promptQueueing={false} onCancel={vi.fn()} />);
      const send = vi.spyOn(wsClient, 'send').mockReturnValue('prompt-1');
      const image = new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' });
      const read = vi.spyOn(image, 'arrayBuffer');

      pickFiles([image]);
      await waitFor(() => {
        expect(screen.getByText('shot.png')).toBeTruthy();
      });
      const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
      fireEvent.change(textarea, { target: { value: 'Look' } });
      fireEvent.keyDown(textarea, { key: 'Enter' });

      expect(send).toHaveBeenCalledExactlyOnceWith({
        type: 'session.prompt',
        sessionId: 'sess-1',
        text: 'Look',
        attachments: [{ name: 'shot.png', mimeType: 'image/png', size: 4, path: '/Users/example/shot.png' }],
      });
      expect(read).not.toHaveBeenCalled();
    } finally {
      window.aiOrchestrator = originalBridge;
    }
  });
});
