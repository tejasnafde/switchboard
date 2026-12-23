/**
 * An assistant message's markdown with its closed ```mermaid and ```chart
 * blocks drawn by ChatVisual and its ```html-live blocks run by HtmlLiveFrame.
 * A message with none renders exactly as before.
 */
import { forwardRef, memo, useMemo, type CSSProperties } from 'react'
import { splitVisualBlocks } from '@shared/chat-visuals'
import { MarkdownWithCopyControls } from '../MarkdownWithCopyControls'
import { ChatVisual } from './ChatVisual'
import { HtmlLiveFrame } from './HtmlLiveFrame'

const VISUAL_FENCE_HINT = /(?:```|~~~)\s*(?:mermaid|chart|html-live)/i

interface MessageMarkdownProps {
  markdown: string
  mutable: boolean
  className: string
  style?: CSSProperties
  /** The chat it is in: Save as file, Send to agent and the still image's backend. */
  sessionId?: string
  /** The chat's folder: a relative file mention in the text resolves against it. */
  cwd?: string
  /** An agent's reply: its file links open (needs sessionId). */
  fileLinks?: boolean
  /** Opens a clicked markdown image full size. */
  onOpenImage?: (src: string) => void
}

export const MessageMarkdown = memo(
  forwardRef<HTMLDivElement, MessageMarkdownProps>(function MessageMarkdown(
    { markdown, mutable, className, style, sessionId, cwd, fileLinks, onOpenImage },
    ref,
  ) {
    const segments = useMemo(() => (VISUAL_FENCE_HINT.test(markdown) ? splitVisualBlocks(markdown) : null), [markdown])
    if (!segments || (segments.length === 1 && segments[0].kind === 'markdown')) {
      return (
        <MarkdownWithCopyControls
          ref={ref}
          markdown={markdown}
          mutable={mutable}
          className={className}
          style={style}
          cwd={cwd}
          fileLinkSessionId={fileLinks ? sessionId : undefined}
          onOpenImage={onOpenImage}
        />
      )
    }
    return (
      <div ref={ref} className={className} style={style}>
        {segments.map((segment, i) =>
          segment.kind === 'markdown' ? (
            // Only the last piece can still be streaming.
            <MarkdownWithCopyControls
              key={`markdown-${i}`}
              markdown={segment.text}
              mutable={mutable && i === segments.length - 1}
              className=""
              cwd={cwd}
              fileLinkSessionId={fileLinks ? sessionId : undefined}
              onOpenImage={onOpenImage}
            />
          ) : segment.kind === 'html-live' ? (
            segment.closed || mutable ? (
              <HtmlLiveFrame
                key={`${i}:html-live:${segment.closed}`}
                source={segment.source}
                title={segment.title}
                closed={segment.closed}
                sessionId={sessionId}
              />
            ) : (
              // A finished message whose block never closed: plain code.
              <MarkdownWithCopyControls
                key={`markdown-${i}`}
                markdown={`\`\`\`html\n${segment.source}\n\`\`\``}
                mutable={false}
                className=""
              />
            )
          ) : (
            <ChatVisual key={`${i}:${segment.source}`} kind={segment.kind} source={segment.source} />
          ),
        )}
      </div>
    )
  }),
)
