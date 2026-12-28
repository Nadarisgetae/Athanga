import { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

export function isSafeExternalUrl(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function extractCodeText(children: unknown): string {
  if (typeof children === 'string') return children;
  if (Array.isArray(children)) return children.map(extractCodeText).join('');
  return '';
}

function CodeBlock({
  className,
  children,
}: {
  className?: string | undefined;
  children?: React.ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const text = extractCodeText(children).replace(/\n$/, '');
  const match = /language-([\w-]+)/.exec(className ?? '');
  const language = match?.[1];

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  };

  return (
    <div className="code-block">
      <div className="code-block-header">
        <span>{language ?? 'code'}</span>
        <button type="button" onClick={() => void handleCopy()}>
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre>
        <code className={className}>{text}</code>
      </pre>
    </div>
  );
}

export interface SafeMarkdownProps {
  text: string;
}

/**
 * Safe Markdown renderer for model output (M20, §3.2):
 * - No raw HTML execution (no `rehype-raw`).
 * - Remote images are NEVER loaded (rendered as plain placeholder text).
 * - Links allow `https://` only and show a confirmation with the full URL before opening externally.
 * - Fenced code blocks include a Copy button.
 */
export function SafeMarkdown({ text }: SafeMarkdownProps) {
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          img: ({ alt, src }) => (
            <span className="blocked-image" data-testid="blocked-image">
              [Image blocked for privacy{alt ? `: ${alt}` : src ? `: ${src}` : ''}]
            </span>
          ),
          a: ({ href, children }) => {
            const safeUrl = isSafeExternalUrl(href);
            if (!safeUrl) {
              return <span className="blocked-link">{children} [blocked link]</span>;
            }
            return (
              <button
                type="button"
                className="link-button"
                title={safeUrl}
                onClick={() => {
                  const ok = window.confirm(`Open external link in your browser?\n\n${safeUrl}`);
                  if (ok) {
                    void window.athangaShell.openExternal(safeUrl);
                  }
                }}
              >
                {children}
              </button>
            );
          },
          pre: ({ children }) => <>{children}</>,
          code: ({ className, children, ...props }) => {
            const isBlock = Boolean(className) || extractCodeText(children).includes('\n');
            if (isBlock) {
              return <CodeBlock className={className}>{children}</CodeBlock>;
            }
            return (
              <code className="inline-code" {...props}>
                {children}
              </code>
            );
          },
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
