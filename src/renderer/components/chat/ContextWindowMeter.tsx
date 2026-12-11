import { memo } from 'react'
import { formatTokens } from '@shared/format'
import { contextMeterView } from '@shared/context-meter'
import type { LeftTone } from '@shared/usage-left'
import { cn } from '../../lib/utils'

export interface ContextWindowUsage {
  usedTokens: number
  maxTokens: number | null
  totalProcessedTokens?: number
}

const STROKE: Record<LeftTone, string> = {
  neutral: 'stroke-[var(--bar-neutral)]',
  warning: 'stroke-[var(--warning)]',
  error: 'stroke-[var(--error)]',
}

const RADIUS = 6
const CIRCUMFERENCE = 2 * Math.PI * RADIUS

/**
 * A 16px ring filled to the share of the context window LEFT, with that percent
 * beside it. Same rule as the usage bars (`contextMeterView`: `leftPercent`,
 * then `leftTone`). Without a window size it shows the tokens used only.
 */
export const ContextWindowMeter = memo(function ContextWindowMeter({ usage }: { usage: ContextWindowUsage }) {
  const view = contextMeterView(usage.usedTokens, usage.maxTokens)
  const title =
    view.left === null
      ? view.label
      : `${view.label}, ${formatTokens(usage.usedTokens)} of ${formatTokens(usage.maxTokens)} tokens used`
  return (
    <span
      role="img"
      aria-label={view.label}
      title={title}
      data-context-meter
      className="inline-flex items-center gap-[5px]"
    >
      {view.left !== null && (
        <svg aria-hidden="true" viewBox="0 0 16 16" className="size-[16px] shrink-0 -rotate-90">
          <circle cx="8" cy="8" r={RADIUS} fill="none" strokeWidth="2" className="stroke-[var(--bar-track)]" />
          <circle
            cx="8"
            cy="8"
            r={RADIUS}
            fill="none"
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray={CIRCUMFERENCE}
            strokeDashoffset={CIRCUMFERENCE * (1 - view.left / 100)}
            className={cn('sb-tr-meter', STROKE[view.tone])}
          />
        </svg>
      )}
      <span className="text-[11px] font-[500] leading-none text-[var(--text-secondary)] tabular-nums">
        {view.left === null ? formatTokens(usage.usedTokens) : `${view.left}% left`}
      </span>
    </span>
  )
})
