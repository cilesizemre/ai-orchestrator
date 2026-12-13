import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Composer, type ComposerCommand } from '../../web/chat/Composer.js';

const COMMANDS: ComposerCommand[] = [
  { name: 'ai-impl', description: 'Delegate stages through impl', inputHint: null },
  { name: 'plan', description: 'Create an implementation plan', inputHint: '[goal]' },
  { name: 'review', description: 'Review the current diff', inputHint: null },
];

afterEach(() => {
  cleanup();
});

describe('Composer', () => {
  it('sends message and clears input on Enter', () => {
    const onSend = vi.fn();
    const onCancel = vi.fn();
    render(
      <Composer
        sessionId="sess-1"
        status="idle"
        commands={COMMANDS}
        promptQueueing={false}
        onSend={onSend}
        onCancel={onCancel}
      />,
    );

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Hello coordinator' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith('Hello coordinator');
    expect(textarea.value).toBe('');
  });

  it('allows newline on Shift+Enter without sending', () => {
    const onSend = vi.fn();
    const onCancel = vi.fn();
    render(
      <Composer
        sessionId="sess-1"
        status="idle"
        commands={COMMANDS}
        promptQueueing={false}
        onSend={onSend}
        onCancel={onCancel}
      />,
    );

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Line 1' } });
    const notPrevented = fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true });

    expect(onSend).not.toHaveBeenCalled();
    expect(notPrevented).toBe(true);
    expect(textarea.value).toBe('Line 1');
  });

  it('sends cancel on Escape while running and disables input unless promptQueueing is true', () => {
    const onSend = vi.fn();
    const onCancel = vi.fn();
    const { rerender } = render(
      <Composer
        sessionId="sess-1"
        status="running"
        commands={COMMANDS}
        promptQueueing={false}
        onSend={onSend}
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
        onSend={onSend}
        onCancel={onCancel}
      />,
    );

    expect(textarea.disabled).toBe(false);
    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(2);
  });

  it('lists and filters slash commands when typing /', () => {
    const onSend = vi.fn();
    const onCancel = vi.fn();
    render(
      <Composer
        sessionId="sess-1"
        status="idle"
        commands={COMMANDS}
        promptQueueing={false}
        onSend={onSend}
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
    expect(onSend).not.toHaveBeenCalled();
  });

  it('opens file matches when typing @ and inserts selected path', async () => {
    const onSend = vi.fn();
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
        onSend={onSend}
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
    const onSend = vi.fn();
    render(
      <Composer
        sessionId="sess-1"
        status="idle"
        commands={COMMANDS}
        promptQueueing={false}
        onSend={onSend}
        onCancel={vi.fn()}
      />,
    );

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

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]?.[0]).toBe('Describe this screenshot');
    expect(onSend.mock.calls[0]?.[1]).toEqual([
      expect.objectContaining({ name: 'screen.png', mimeType: 'image/png', size: 4 }),
    ]);
    expect(screen.queryByText('screen.png')).toBeNull();
  });

  it('attaches copied files on paste, keeps pasted plain text as text, and supports drop and file picker', async () => {
    const onSend = vi.fn();
    render(
      <Composer
        sessionId="sess-1"
        status="idle"
        commands={COMMANDS}
        promptQueueing={false}
        onSend={onSend}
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
});
