import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Message } from '../../web/chat/Message.js';
import { SubagentCard, type SubagentItem } from '../../web/chat/SubagentCard.js';
import { useAppStore } from '../../web/state/store.js';
import { TEST_AUTH_TOKEN } from './authTokenSetup.js';

const originalAiOrchestrator = window.aiOrchestrator;
const STORED_NAME = `${'0123456789abcdef'.repeat(4)}.png`;
const ATTACHMENT_PATH = `/api/sessions/s1/attachments/${STORED_NAME}`;

function mockImageFetch() {
  return vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(new Blob(['png'], { type: 'image/png' }), { status: 200 }),
  );
}

afterEach(() => {
  cleanup();
  useAppStore.getState().clearError();
  if (originalAiOrchestrator === undefined) {
    delete window.aiOrchestrator;
  } else {
    window.aiOrchestrator = originalAiOrchestrator;
  }
  vi.restoreAllMocks();
});

describe('Message markdown links', () => {
  it('preserves file:// and https:// href attributes in assistant markdown links', () => {
    render(
      <Message
        role="assistant"
        text="See [my file](file:///Users/example/my%20file.md#L10-L20) and [docs](https://example.com/docs)."
      />,
    );

    const fileLink = screen.getByRole('link', { name: 'my file' });
    const httpsLink = screen.getByRole('link', { name: 'docs' });

    expect(fileLink.getAttribute('href')).toBe('file:///Users/example/my%20file.md#L10-L20');
    expect(httpsLink.getAttribute('href')).toBe('https://example.com/docs');
  });

  it('sanitizes javascript: and data: links so they have no unsafe href', () => {
    render(
      <Message
        role="assistant"
        text="Bad [js](javascript:alert(1)) and [data](data:text/html,<script>alert(1)</script>)."
      />,
    );

    const jsAnchor = screen.getByText('js').closest('a');
    const dataAnchor = screen.getByText('data').closest('a');

    expect(jsAnchor).not.toBeNull();
    expect(jsAnchor?.getAttribute('href')).toBeNull();
    expect(dataAnchor).not.toBeNull();
    expect(dataAnchor?.getAttribute('href')).toBeNull();
  });

  it('strips file:// when used in markdown image src', () => {
    const { container } = render(
      <Message role="assistant" text="![img](file:///tmp/secret.png)" />,
    );

    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('img');
    expect(container.innerHTML).not.toContain('file:');
  });

  it('shows a remote markdown image as a link with its alt text and URL instead of loading it', () => {
    const { container } = render(
      <Message
        role="assistant"
        text="![secret](https://evil.example/leak.png?d=1) and ![](//evil.example/other.png)"
      />,
    );

    expect(container.querySelector('img')).toBeNull();
    const link = screen.getByRole('link', { name: 'secret (https://evil.example/leak.png?d=1)' });
    expect(link.getAttribute('href')).toBe('https://evil.example/leak.png?d=1');
    expect(screen.getByRole('link', { name: '//evil.example/other.png' })).toBeTruthy();
  });

  it('loads an attachment image of the current session with the token header into a blob URL', async () => {
    const fetchSpy = mockImageFetch();
    const { container } = render(<Message role="assistant" sessionId="s1" text={`![chart](${ATTACHMENT_PATH})`} />);

    await waitFor(() => {
      expect(container.querySelector('img')?.getAttribute('src')).toMatch(/^blob:/);
    });
    expect(container.querySelector('img')?.getAttribute('alt')).toBe('chart');
    expect(fetchSpy).toHaveBeenCalledWith(
      new URL(ATTACHMENT_PATH, window.location.href).href,
      expect.objectContaining({ headers: { Authorization: `Bearer ${TEST_AUTH_TOKEN}` } }),
    );
  });

  it.each([
    ['another API route', '/api/subscriptions/agy/preflight'],
    ['an API route with a query', '/api/cli/profiles?repo=x&profile=y'],
    ['an absolute URL to another API route', `${window.location.origin}/api/subscriptions/agy/preflight`],
    ['an attachment of another session', `/api/sessions/s2/attachments/${STORED_NAME}`],
    ['an attachment name that is not a hash', '/api/sessions/s1/attachments/a.png'],
    ['a path that leaves the attachments folder', `/api/sessions/s1/attachments/../../../subscriptions/agy/preflight`],
    ['an encoded path that leaves the attachments folder', `/api/sessions/s1/attachments/%2e%2e/%2e%2e/%2e%2e/subscriptions/agy/preflight`],
    ['an attachment path with a query', `${ATTACHMENT_PATH}?profile=y`],
  ])('shows %s as link text without fetching it', async (_label, src) => {
    const fetchSpy = mockImageFetch();
    const { container } = render(<Message role="assistant" sessionId="s1" text={`![x](${src})`} />);

    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByTestId('remote-image').textContent).toBe(`x (${src})`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('shows an attachment image as link text when the message has no session', async () => {
    const fetchSpy = mockImageFetch();
    const { container } = render(<Message role="assistant" text={`![x](${ATTACHMENT_PATH})`} />);

    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByTestId('remote-image')).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('loads an attachment image in a nested subagent message of the current session', async () => {
    const fetchSpy = mockImageFetch();
    const inner: SubagentItem = {
      kind: 'subagent',
      id: 'inner',
      title: 'Inner',
      model: null,
      effort: null,
      items: [{ kind: 'assistant', text: `![chart](${ATTACHMENT_PATH})`, at: '2026-12-01T10:00:00.000Z' }],
    };
    const outer: SubagentItem = { ...inner, id: 'outer', title: 'Outer', items: [inner] };
    const { container } = render(<SubagentCard item={outer} sessionId="s1" />);

    await waitFor(() => {
      expect(container.querySelector('img')?.getAttribute('src')).toMatch(/^blob:/);
    });
    expect(fetchSpy).toHaveBeenCalledWith(new URL(ATTACHMENT_PATH, window.location.href).href, expect.anything());
  });

  it('loads a user attachment image with the token header and revokes its blob URL on unmount', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(new Blob(['png'], { type: 'image/png' }), { status: 200 }),
    );
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL');
    const { unmount } = render(
      <Message
        role="user"
        text=""
        sessionId="s1"
        attachments={[{ id: 'a1', kind: 'image', name: 'a.png', storedName: 'a.png', mimeType: 'image/png', size: 3 }]}
      />,
    );

    const img = await screen.findByTestId('message-attachment-image');
    await waitFor(() => expect(img.getAttribute('src')).toMatch(/^blob:/));
    const objectUrl = img.getAttribute('src');
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/sessions/s1/attachments/a.png',
      expect.objectContaining({ headers: { Authorization: `Bearer ${TEST_AUTH_TOKEN}` } }),
    );
    unmount();
    expect(revokeSpy).toHaveBeenCalledWith(objectUrl);
  });

  it('shows the alt text when an app image cannot be loaded', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('unauthorized', { status: 401 }));
    render(<Message role="assistant" sessionId="s1" text={`![chart](${ATTACHMENT_PATH})`} />);

    expect((await screen.findByTestId('image-load-failed')).textContent).toBe('chart');
  });

  it('does not nest links when a remote image sits inside a link', () => {
    const { container } = render(
      <Message role="assistant" text="[![badge](https://evil.example/b.svg)](https://example.com/ci)" />,
    );

    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelectorAll('a')).toHaveLength(1);
    expect(screen.getByRole('link').getAttribute('href')).toBe('https://example.com/ci');
    expect(container.textContent).toContain('badge (https://evil.example/b.svg)');
  });

  it('prevents default and calls window.aiOrchestrator.openLink when clicking a file:// link in Electron', async () => {
    const openLink = vi.fn().mockResolvedValue({ ok: true });
    window.aiOrchestrator = {
      getPathForFile: () => '',
      openLink,
    };

    render(
      <Message
        role="assistant"
        text="Open [notes.md](file:///Users/example/my%20file.md#L10-L20)"
      />,
    );

    const link = screen.getByRole('link', { name: 'notes.md' });
    const notPrevented = fireEvent.click(link);

    expect(notPrevented).toBe(false);
    await waitFor(() => {
      expect(openLink).toHaveBeenCalledWith('file:///Users/example/my%20file.md#L10-L20');
    });
  });

  it('calls window.aiOrchestrator.openLink when clicking an https:// link in Electron', async () => {
    const openLink = vi.fn().mockResolvedValue({ ok: true });
    window.aiOrchestrator = {
      getPathForFile: () => '',
      openLink,
    };

    render(<Message role="assistant" text="Visit [docs](https://example.com/docs)" />);

    const link = screen.getByRole('link', { name: 'docs' });
    const notPrevented = fireEvent.click(link);

    expect(notPrevented).toBe(false);
    await waitFor(() => {
      expect(openLink).toHaveBeenCalledWith('https://example.com/docs');
    });
  });

  it('posts to /api/open-file when clicking a file:// link in browser mode', async () => {
    delete window.aiOrchestrator;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    render(
      <Message
        role="assistant"
        text="Open [notes.md](file:///Users/example/my%20file.md#L10-L20)"
      />,
    );

    const link = screen.getByRole('link', { name: 'notes.md' });
    const notPrevented = fireEvent.click(link);

    expect(notPrevented).toBe(false);
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith('/api/open-file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TEST_AUTH_TOKEN}` },
        body: JSON.stringify({ url: 'file:///Users/example/my%20file.md#L10-L20' }),
      });
    });
  });

  it('records lastError in store when openLink resolves with ok: false', async () => {
    const openLink = vi
      .fn()
      .mockResolvedValue({ ok: false, error: 'File not found: /tmp/missing.md' });
    window.aiOrchestrator = {
      getPathForFile: () => '',
      openLink,
    };

    render(<Message role="assistant" text="Open [missing.md](file:///tmp/missing.md)" />);

    fireEvent.click(screen.getByRole('link', { name: 'missing.md' }));

    await waitFor(() => {
      expect(useAppStore.getState().lastError).toBe('File not found: /tmp/missing.md');
    });
  });
});

describe('Message copy buttons', () => {
  function mockClipboard() {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(navigator, 'clipboard', 'get').mockReturnValue({ writeText } as unknown as Clipboard);
    return writeText;
  }

  it('copies the exact code of a fenced code block', async () => {
    const writeText = mockClipboard();
    render(<Message role="assistant" text={'Run this:\n\n```ts\nconst a = 1;\nconsole.log(a);\n```'} />);

    fireEvent.click(screen.getByTestId('code-copy'));

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('const a = 1;\nconsole.log(a);');
    });
    expect(await screen.findByText('Copied')).toBeTruthy();
  });

  it('keeps the code copy button outside the code element', () => {
    const { container } = render(<Message role="assistant" text={'```\nls -la\n```'} />);

    const pre = container.querySelector('pre');
    expect(pre?.textContent).toBe('ls -la\n');
    expect(pre?.contains(screen.getByTestId('code-copy'))).toBe(false);
  });

  it('copies the raw markdown of an assistant message', async () => {
    const writeText = mockClipboard();
    const text = 'Hello **world**\n\n- item';
    render(<Message role="assistant" text={text} />);

    fireEvent.click(screen.getByRole('button', { name: 'Copy message' }));

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(text);
    });
  });

  it('copies the raw text of a user message without the button label', async () => {
    const writeText = mockClipboard();
    render(<Message role="user" text="Please fix the bug" />);

    const button = screen.getByTestId('message-copy');
    expect(button.textContent).toBe('Copy');
    fireEvent.click(button);

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('Please fix the bug');
    });
    expect(await screen.findByText('Copied')).toBeTruthy();
  });

  it('keeps the user message copy button outside the text bubble', () => {
    render(<Message role="user" text="Bubble text" />);

    const bubble = screen.getByText('Bubble text');
    expect(bubble.textContent).toBe('Bubble text');
    expect(bubble.contains(screen.getByTestId('message-copy'))).toBe(false);
  });

  it('shows Copy failed when the clipboard rejects', async () => {
    const writeText = mockClipboard();
    writeText.mockRejectedValue(new Error('denied'));
    render(<Message role="user" text="Nope" />);

    fireEvent.click(screen.getByTestId('message-copy'));

    expect(await screen.findByText('Copy failed')).toBeTruthy();
  });

  it('renders no message copy button when the text is empty', () => {
    render(<Message role="assistant" text="" />);

    expect(screen.queryByTestId('message-copy')).toBeNull();
  });
});
