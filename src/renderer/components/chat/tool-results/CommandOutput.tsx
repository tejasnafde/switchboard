import { useLayoutEffect, useMemo, useRef, type CSSProperties } from 'react'
import { parseAnsi, type AnsiColor, type AnsiSegment } from '@shared/tool-results'

export const COMMAND_TAIL_LINES = 400
/** How close to the bottom (px) still counts as following the output. */
const FOLLOW_SLACK_PX = 24

const COLOR_VARS: Record<AnsiColor, string> = {
  red: 'var(--error)',
  green: 'var(--success)',
  yellow: 'var(--warning)',
  blue: 'var(--accent)',
  cyan: 'var(--accent)',
  magenta: 'var(--accent)',
  white: 'var(--text-primary)',
  gray: 'var(--text-muted)',
}

/** The last `max` lines of `text`, and whether anything was cut. */
export function tailLines(text: string, max: number): { text: string; cut: boolean } {
  const lines = text.split('\n')
  if (lines.length <= max) return { text, cut: false }
  return { text: lines.slice(-max).join('\n'), cut: true }
}

/** A progress bar rewrites its line with `\r`: keep what the terminal would show. */
function collapseCarriageReturns(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.slice(line.lastIndexOf('\r') + 1))
    .join('\n')
}

function segmentStyle(segment: AnsiSegment): CSSProperties | undefined {
  if (!segment.fg && !segment.bold && !segment.dim) return undefined
  return {
    ...(segment.fg ? { color: COLOR_VARS[segment.fg] } : {}),
    ...(segment.bold ? { fontWeight: 600 } : {}),
    ...(segment.dim ? { opacity: 0.7 } : {}),
  }
}

export function CommandOutput({ output, running = false }: { output: string; running?: boolean }) {
  const scrollerRef = useRef<HTMLDivElement>(null)
  const followRef = useRef(true)
  const { segments, cut } = useMemo(() => {
    const tail = tailLines(collapseCarriageReturns(output.replace(/\n+$/, '')), COMMAND_TAIL_LINES)
    return { segments: parseAnsi(tail.text), cut: tail.cut }
  }, [output])

  // Open at the end, then stay pinned there while the command runs, unless
  // the user scrolled up to read something.
  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    if (scroller && followRef.current) scroller.scrollTop = scroller.scrollHeight
  }, [segments, running])

  return (
    <div
      ref={scrollerRef}
      data-tool-result="command"
      onScroll={(event) => {
        const el = event.currentTarget
        followRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_SLACK_PX
      }}
      className="max-h-[320px] overflow-auto rounded-[6px] border border-[var(--border)] bg-[var(--bg-secondary)] px-[10px] py-[6px] font-[family-name:var(--font-mono)] text-[12px] leading-[1.55] text-[var(--text-primary)]"
    >
      {cut && <div className="italic text-[var(--text-muted)]">Earlier output not shown</div>}
      <pre className="m-0 whitespace-pre-wrap break-words font-[inherit]">
        {segments.map((segment, i) => (
          <span key={i} style={segmentStyle(segment)}>
            {segment.text}
          </span>
        ))}
      </pre>
    </div>
  )
}
