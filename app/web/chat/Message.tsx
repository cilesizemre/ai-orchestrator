import { createContext, useCallback, useContext, useMemo, useRef, type MouseEvent, type ReactNode } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { sessionAttachmentPath } from '../../shared/attachmentPaths.js';
import type { AttachmentRef, Backend } from '../../shared/types.js';
import { useAppStore } from '../state/store.js';
import { formatBytes } from './attachments.js';
import { AuthorizedImage } from './AuthorizedImage.js';
import { copyText } from './clipboard.js';
import { CopyButton } from './CopyButton.js';
import {
  openChatLink,
  sessionAttachmentHref,
  shouldInterceptLinkClick,
  transformMarkdownUrl,
  type OpenChatLinkResult,
} from './links.js';

export interface MessageProps {
  role: 'user' | 'assistant';
  text: string;
  backend?: Backend;
  compact?: boolean;
  sessionId?: string;
  attachments?: AttachmentRef[];
  onPreviewImage?: (image: { src: string; name: string }) => void;
  onOpenLink?: (href: string) => Promise<OpenChatLinkResult> | void;
}

const BACKEND_BG: Record<Backend, string> = {
  claude: 'bg-claude',
  opencode: 'bg-opencode',
  agy: 'bg-agy',
  deepseek: 'bg-deepseek',
  codex: 'bg-codex',
};

const BACKEND_INITIAL: Record<Backend, string> = {
  claude: 'C',
  opencode: 'O',
  agy: 'A',
  deepseek: 'D',
  codex: 'X',
};

const HOVER_COPY_BUTTON_CLASS =
  'rounded-[6px] border border-line2 bg-panel2 px-1.5 py-0.5 text-[11px] leading-none text-muted opacity-0 transition-opacity hover:text-text focus-visible:opacity-100';

function readCodeText(pre: HTMLPreElement | null): string {
  return (pre?.textContent ?? '').replace(/\n$/, '');
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const preRef = useRef<HTMLPreElement | null>(null);
  const copyCode = useCallback(() => copyText(readCodeText(preRef.current)), []);
  return (
    <div className="group/code relative">
      <pre
        ref={preRef}
        className="my-2 overflow-x-auto rounded-[8px] border border-line bg-panel p-3 font-mono text-[12.5px] leading-relaxed [&_code]:bg-transparent [&_code]:p-0"
      >
        {children}
      </pre>
      <CopyButton
        onCopy={copyCode}
        ariaLabel="Copy code"
        testId="code-copy"
        className={`absolute top-1.5 right-1.5 group-hover/code:opacity-100 ${HOVER_COPY_BUTTON_CLASS}`}
      />
    </div>
  );
}

function MessageCopyButton({ text, className = '' }: { text: string; className?: string }) {
  const copyMessage = useCallback(() => copyText(text), [text]);
  return (
    <CopyButton
      onCopy={copyMessage}
      ariaLabel="Copy message"
      testId="message-copy"
      className={`group-hover/message:opacity-100 ${HOVER_COPY_BUTTON_CLASS} ${className}`}
    />
  );
}

const InsideLinkContext = createContext(false);
const MessageSessionContext = createContext<string | undefined>(undefined);

function MarkdownLink({
  href,
  onOpenLink,
  children,
}: {
  href: string | undefined;
  onOpenLink?: MessageProps['onOpenLink'];
  children?: ReactNode;
}) {
  const content = <InsideLinkContext.Provider value>{children}</InsideLinkContext.Provider>;
  if (!href) {
    return (
      <a
        className="text-accent underline hover:opacity-85"
        onClick={(event) => event.preventDefault()}
      >
        {content}
      </a>
    );
  }

  const handleLinkClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (onOpenLink || shouldInterceptLinkClick(href)) {
      event.preventDefault();
      Promise.resolve(onOpenLink ? onOpenLink(href) : openChatLink(href))
        .then((result) => {
          if (result && result.ok === false) {
            useAppStore.getState().setError(result.error || 'Failed to open link');
          }
        })
        .catch((err: unknown) => {
          useAppStore.getState().setError(err instanceof Error ? err.message : 'Failed to open link');
        });
    }
  };

  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="text-accent underline hover:opacity-85"
      onClick={handleLinkClick}
    >
      {content}
    </a>
  );
}

function MarkdownImage({
  src,
  alt,
  onOpenLink,
}: {
  src: string;
  alt: string;
  onOpenLink?: MessageProps['onOpenLink'];
}) {
  const insideLink = useContext(InsideLinkContext);
  const attachmentHref = sessionAttachmentHref(src, useContext(MessageSessionContext));
  if (attachmentHref) {
    return <AuthorizedImage src={attachmentHref} alt={alt} className="my-1 max-w-full rounded-[6px]" />;
  }
  if (!src) {
    return alt ? <span>{alt}</span> : null;
  }
  const label = alt ? `${alt} (${src})` : src;
  if (insideLink) {
    return <span data-testid="remote-image">{label}</span>;
  }
  return (
    <span data-testid="remote-image">
      <MarkdownLink href={src} onOpenLink={onOpenLink}>{label}</MarkdownLink>
    </span>
  );
}

function createMarkdownComponents(onOpenLink?: MessageProps['onOpenLink']): Components {
  return {
    p: ({ children }) => <p className="my-1.5 leading-relaxed first:mt-0 last:mb-0">{children}</p>,
    h1: ({ children }) => <h1 className="mt-3 mb-1.5 text-[18px] font-semibold first:mt-0">{children}</h1>,
    h2: ({ children }) => <h2 className="mt-3 mb-1.5 text-[16px] font-semibold first:mt-0">{children}</h2>,
    h3: ({ children }) => <h3 className="mt-2.5 mb-1 text-[14.5px] font-semibold first:mt-0">{children}</h3>,
    ul: ({ children }) => <ul className="my-1.5 list-disc space-y-0.5 pl-5">{children}</ul>,
    ol: ({ children }) => <ol className="my-1.5 list-decimal space-y-0.5 pl-5">{children}</ol>,
    li: ({ children }) => <li className="leading-relaxed">{children}</li>,
    blockquote: ({ children }) => (
      <blockquote className="my-2 border-l-2 border-line2 pl-3 text-muted">{children}</blockquote>
    ),
    pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
    code: ({ children }) => (
      <code className="rounded bg-panel2 px-1.5 py-0.5 font-mono text-[12.5px] text-text">{children}</code>
    ),
    a: ({ href, children }) => (
      <MarkdownLink href={href} onOpenLink={onOpenLink}>{children}</MarkdownLink>
    ),
    img: ({ src, alt }) => (
      <MarkdownImage src={typeof src === 'string' ? src : ''} alt={alt ?? ''} onOpenLink={onOpenLink} />
    ),
    table: ({ children }) => (
      <div className="my-2 overflow-x-auto">
        <table className="w-full border-collapse text-left text-[12.5px]">{children}</table>
      </div>
    ),
    th: ({ children }) => (
      <th className="border border-line bg-panel2 px-2.5 py-1.5 font-semibold text-text">{children}</th>
    ),
    td: ({ children }) => <td className="border border-line px-2.5 py-1.5 text-text">{children}</td>,
    hr: () => <hr className="my-3 border-line" />,
  };
}

const MARKDOWN_COMPONENTS = createMarkdownComponents();

export function Message({
  role,
  text,
  backend = 'claude',
  compact = false,
  sessionId,
  attachments,
  onPreviewImage,
  onOpenLink,
}: MessageProps) {
  const markdownComponents = useMemo(
    () => (onOpenLink ? createMarkdownComponents(onOpenLink) : MARKDOWN_COMPONENTS),
    [onOpenLink],
  );

  if (role === 'user') {
    const hasAttachments = Boolean(attachments && attachments.length > 0);
    return (
      <div className="group/message flex max-w-[80%] flex-col items-end gap-1 self-end">
        <div className="max-w-full rounded-[14px] rounded-br-[4px] border border-line bg-panel2 px-3.5 py-2.5 text-[14px] whitespace-pre-wrap break-words text-text">
          {hasAttachments && (
            <div className={`flex flex-wrap gap-2 ${text ? 'mb-2' : ''}`}>
              {attachments!.map((ref) => {
                const src = sessionId ? sessionAttachmentPath(sessionId, ref.storedName) : '';
                if (ref.kind === 'image') {
                  return (
                    <button
                      key={ref.id}
                      type="button"
                      onClick={() => onPreviewImage?.({ src, name: ref.name })}
                      title={ref.name}
                      className="overflow-hidden rounded-[8px] border border-line bg-panel hover:border-accent"
                    >
                      <AuthorizedImage
                        data-testid="message-attachment-image"
                        src={src}
                        alt={ref.name}
                        className="max-h-40 max-w-[240px] object-cover"
                      />
                    </button>
                  );
                }
                return (
                  <div
                    key={ref.id}
                    data-testid="message-attachment-file"
                    className="flex items-center gap-2 rounded-[8px] border border-line bg-panel px-2.5 py-1.5 text-[12px]"
                  >
                    <span
                      aria-hidden="true"
                      className="grid h-6 w-6 shrink-0 place-items-center rounded-[5px] border border-line bg-panel2 text-[10px] font-semibold text-muted"
                    >
                      FILE
                    </span>
                    <span className="min-w-0">
                      <span className="block truncate font-medium text-text">{ref.name}</span>
                      <span className="block text-[10.5px] text-dim">
                        {formatBytes(ref.size)}
                        {ref.copiedToCheckout ? ` · copied to ${ref.copiedToCheckout}` : ''}
                      </span>
                    </span>
                  </div>
                );
              })}
            </div>
          )}
          {text}
        </div>
        {text && <MessageCopyButton text={text} />}
      </div>
    );
  }

  return (
    <div className="group/message flex gap-2.5">
      {!compact && (
        <div
          aria-hidden="true"
          className={`grid h-6 w-6 shrink-0 place-items-center rounded-[7px] text-[12px] font-bold text-[#111] ${BACKEND_BG[backend]}`}
        >
          {BACKEND_INITIAL[backend]}
        </div>
      )}
      <div className="min-w-0 flex-1 text-[14px] text-text">
        <MessageSessionContext.Provider value={sessionId}>
          <Markdown
            remarkPlugins={[remarkGfm]}
            urlTransform={transformMarkdownUrl}
            components={markdownComponents}
          >
            {text}
          </Markdown>
        </MessageSessionContext.Provider>
        {text && <MessageCopyButton text={text} className="mt-1" />}
      </div>
    </div>
  );
}
