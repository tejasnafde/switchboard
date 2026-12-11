import { memo } from 'react'
import { contextPercent, formatTokens } from '@shared/format'
import { leftPercent, leftTone, type LeftTone } from '@shared/usage-left'
import { cn } from '../../lib/utils'

export interface ContextWindowUsage {
  usedTokens: number
  /** Null until the agent names its context size: the meter then shows tokens, never a guessed percent. */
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
 * beside it. Same rule as the usage bars: `leftPercent`, then `leftTone`.
 */
export const ContextWindowMeter = memo(function ContextWindowMeter({ usage }: { usage: ContextWindowUsage }) {
  const left = leftPercent(contextPercent(usage.usedTokens, usage.maxTokens))
  const label = left === null ? `Context ${formatTokens(usage.usedTokens)} tokens used` : `Context ${left}% left`
  const title =
    left === null
      ? label
      : `${label}, ${formatTokens(usage.usedTokens)} of ${formatTokens(usage.maxTokens)} tokens used`
  return (
    <span role="img" aria-label={label} title={title} className="inline-flex items-center gap-[5px]">
      {left !== null && (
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
            strokeDashoffset={CIRCUMFERENCE * (1 - left / 100)}
            className={cn('sb-tr-meter', STROKE[leftTone(left)])}
          />
        </svg>
      )}
      <span className="text-[11px] font-[500] leading-none text-[var(--text-secondary)] tabular-nums">
        {left === null ? formatTokens(usage.usedTokens) : `${left}% left`}
      </span>
    </span>
  )
})
