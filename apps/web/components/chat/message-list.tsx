'use client';

import { useState, useEffect, useRef } from 'react';
import { ChevronDown, ChevronRight, AlertCircle, CheckCircle2 } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { cn, formatDate } from '@/lib/utils';
import { sanitizeMarkdownHref, type ParsedMessage, type ToolUse } from '@claude-code-mobile/shared';

interface MessageListProps {
  messages: ParsedMessage[];
  isStreaming?: boolean;
  streamingContent?: string;
  showToolDetails?: boolean;
  isLoading?: boolean;
}

export function MessageList({ messages, isStreaming, streamingContent, showToolDetails = true, isLoading }: MessageListProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  // Auto-scroll to bottom on new messages
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, streamingContent]);

  return (
    <div
      ref={scrollRef}
      className="flex-1 overflow-y-auto p-4 space-y-4 scrollbar-hide"
    >
      {isLoading && messages.length === 0 && (
        <div className="flex flex-col items-center justify-center h-full text-muted-foreground">
          <div className="h-8 w-8 border-2 border-primary border-t-transparent rounded-full animate-spin mb-4" />
          <p className="text-center">Loading session history...</p>
        </div>
      )}

      {!isLoading && messages.length === 0 && !isStreaming && (
        <div className="flex flex-col items-center justify-center h-full text-muted-foreground">
          <div className="text-4xl mb-4">💬</div>
          <p className="text-center">
            Start a conversation with Claude Code
          </p>
        </div>
      )}

      {messages.map((message) => (
        <Message key={message.id} message={message} showToolDetails={showToolDetails} />
      ))}

      {isStreaming && streamingContent && (
        <Message
          message={{
            id: 'streaming',
            role: 'assistant',
            content: streamingContent,
            timestamp: new Date(),
          }}
          isStreaming
        />
      )}

      <div ref={bottomRef} />
    </div>
  );
}

interface MessageProps {
  message: ParsedMessage;
  isStreaming?: boolean;
  showToolDetails?: boolean;
}

function Message({ message, isStreaming, showToolDetails = true }: MessageProps) {
  const isUser = message.role === 'user';

  return (
    <div
      className={cn(
        'flex w-full animate-slide-up',
        isUser ? 'justify-end' : 'justify-start'
      )}
    >
      <div
        className={cn(
          'max-w-[85%] md:max-w-[70%] rounded-2xl px-4 py-3',
          isUser
            ? 'bg-primary text-primary-foreground rounded-br-md'
            : 'bg-muted rounded-bl-md'
        )}
      >
        {/* Tool uses with results (only if showToolDetails is enabled) */}
        {showToolDetails && message.toolUses && message.toolUses.length > 0 && (
          <div className="mb-2 space-y-2">
            {message.toolUses.map((tool, i) => (
              <ToolUseDisplay key={tool.id || i} tool={tool} />
            ))}
          </div>
        )}

        {/* Message content */}
        {message.content && (
          <div className="text-mobile-base">
            <MarkdownContent content={message.content} isUser={isUser} />
            {isStreaming && (
              <span className="inline-block w-2 h-4 ml-1 bg-current animate-pulse-dot" />
            )}
          </div>
        )}

        {/* Timestamp */}
        <div
          className={cn(
            'text-xs mt-1 opacity-70',
            isUser ? 'text-right' : 'text-left'
          )}
        >
          {formatDate(message.timestamp)}
        </div>
      </div>
    </div>
  );
}

interface ToolUseDisplayProps {
  tool: ToolUse;
}

function ToolUseDisplay({ tool }: ToolUseDisplayProps) {
  const [isExpanded, setIsExpanded] = useState(false);
  const hasResult = tool.result !== undefined && tool.result !== '';

  // Truncate result for preview (first 3 lines or 200 chars)
  const getPreview = (content: string): string => {
    const lines = content.split('\n').slice(0, 3);
    const preview = lines.join('\n');
    if (preview.length > 200) {
      return preview.slice(0, 200) + '...';
    }
    if (content.split('\n').length > 3) {
      return preview + '...';
    }
    return preview;
  };

  const isLongResult = tool.result && (
    tool.result.split('\n').length > 3 || tool.result.length > 200
  );

  return (
    <div className="rounded-lg bg-background/50 overflow-hidden">
      {/* Tool header - always visible */}
      <button
        onClick={() => hasResult && setIsExpanded(!isExpanded)}
        disabled={!hasResult}
        className={cn(
          "w-full flex items-center gap-2 px-3 py-2 text-left text-xs font-mono",
          hasResult && "hover:bg-background/70 cursor-pointer",
          !hasResult && "cursor-default"
        )}
      >
        {/* Expand/collapse icon */}
        {hasResult ? (
          isExpanded ? (
            <ChevronDown className="h-3 w-3 shrink-0 opacity-70" />
          ) : (
            <ChevronRight className="h-3 w-3 shrink-0 opacity-70" />
          )
        ) : (
          <span className="w-3" />
        )}

        {/* Status icon */}
        {tool.isError ? (
          <AlertCircle className="h-3 w-3 shrink-0 text-destructive" />
        ) : hasResult ? (
          <CheckCircle2 className="h-3 w-3 shrink-0 text-green-500" />
        ) : null}

        {/* Tool name */}
        <span className="font-medium truncate">{tool.name}</span>

        {/* Result preview when collapsed */}
        {hasResult && !isExpanded && isLongResult && (
          <span className="text-muted-foreground truncate ml-auto text-[10px]">
            (tap to expand)
          </span>
        )}
      </button>

      {/* Tool result - collapsible */}
      {hasResult && (
        <div
          className={cn(
            "overflow-hidden transition-all duration-200",
            isExpanded ? "max-h-[500px]" : isLongResult ? "max-h-0" : "max-h-[100px]"
          )}
        >
          <div
            className={cn(
              "px-3 pb-2 text-xs font-mono whitespace-pre-wrap break-all",
              "border-t border-background/50",
              tool.isError && "text-destructive"
            )}
          >
            <div className="pt-2 max-h-[480px] overflow-y-auto">
              {isExpanded || !isLongResult ? tool.result : getPreview(tool.result || '')}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

interface MarkdownContentProps {
  content: string;
  isUser: boolean;
}

function MarkdownContent({ content, isUser }: MarkdownContentProps) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        // Paragraphs
        p: ({ children }) => (
          <p className="mb-2 last:mb-0">{children}</p>
        ),
        // Headers
        h1: ({ children }) => (
          <h1 className="text-lg font-bold mb-2 mt-3 first:mt-0">{children}</h1>
        ),
        h2: ({ children }) => (
          <h2 className="text-base font-bold mb-2 mt-3 first:mt-0">{children}</h2>
        ),
        h3: ({ children }) => (
          <h3 className="text-sm font-bold mb-1 mt-2 first:mt-0">{children}</h3>
        ),
        // Code blocks
        code: ({ className, children, ...props }) => {
          const isInline = !className;
          if (isInline) {
            return (
              <code
                className={cn(
                  "px-1 py-0.5 rounded text-xs font-mono",
                  isUser ? "bg-primary-foreground/20" : "bg-background/50"
                )}
                {...props}
              >
                {children}
              </code>
            );
          }
          return (
            <code
              className={cn(
                "block p-2 rounded text-xs font-mono overflow-x-auto my-2",
                isUser ? "bg-primary-foreground/20" : "bg-background/70"
              )}
              {...props}
            >
              {children}
            </code>
          );
        },
        pre: ({ children }) => (
          <pre className="overflow-x-auto">{children}</pre>
        ),
        // Lists
        ul: ({ children }) => (
          <ul className="list-disc list-inside mb-2 space-y-1">{children}</ul>
        ),
        ol: ({ children }) => (
          <ol className="list-decimal list-inside mb-2 space-y-1">{children}</ol>
        ),
        li: ({ children }) => (
          <li className="ml-2">{children}</li>
        ),
        // Links (sanitized to safe URL schemes only)
        a: ({ href, children }) => {
          const safeHref = sanitizeMarkdownHref(href);
          if (!safeHref) {
            return <span className="underline underline-offset-2 opacity-80">{children}</span>;
          }
          return (
            <a
              href={safeHref}
              target="_blank"
              rel="noopener noreferrer"
              className={cn(
                "underline underline-offset-2",
                isUser ? "text-primary-foreground/90" : "text-blue-500"
              )}
            >
              {children}
            </a>
          );
        },
        // Blockquotes
        blockquote: ({ children }) => (
          <blockquote
            className={cn(
              "border-l-2 pl-3 my-2 italic",
              isUser ? "border-primary-foreground/50" : "border-muted-foreground/50"
            )}
          >
            {children}
          </blockquote>
        ),
        // Tables
        table: ({ children }) => (
          <div className="overflow-x-auto my-2">
            <table className="min-w-full text-xs">{children}</table>
          </div>
        ),
        th: ({ children }) => (
          <th className={cn(
            "px-2 py-1 text-left font-medium border-b",
            isUser ? "border-primary-foreground/30" : "border-muted-foreground/30"
          )}>
            {children}
          </th>
        ),
        td: ({ children }) => (
          <td className={cn(
            "px-2 py-1 border-b",
            isUser ? "border-primary-foreground/20" : "border-muted-foreground/20"
          )}>
            {children}
          </td>
        ),
        // Horizontal rule
        hr: () => (
          <hr className={cn(
            "my-3",
            isUser ? "border-primary-foreground/30" : "border-muted-foreground/30"
          )} />
        ),
        // Strong/Bold
        strong: ({ children }) => (
          <strong className="font-semibold">{children}</strong>
        ),
        // Emphasis/Italic
        em: ({ children }) => (
          <em className="italic">{children}</em>
        ),
      }}
    >
      {content}
    </ReactMarkdown>
  );
}
