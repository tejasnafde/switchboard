/**
 * One limit bar: filled to the shown percent (left, or used when the user
 * flipped it) with a 2px pace tick at the window's time left (or elapsed):
 * where an even pace would be. Hovering the bar says so (`paceTickText`).
 * Number and bar always share one polarity (`shownPercent`).
 */
import type { LeftTone } from '@shared/usage-left'
import { shownPercent } from '@shared/usage-left'
import { paceTickText } from '@shared/usage-view'
import { cn } from '../../lib/utils'

export const FILL_CLASS: Record<LeftTone, string> = {
  neutral: 'bg-[var(--bar-neutral)]',
  warning: 'bg-[var(--warning)]',
  error: 'bg-[var(--error)]',
}

export const TONE_TEXT_CLASS: Record<LeftTone, string> = {
  neutral: 'text-[var(--text-primary)]',
  warning: 'text-[var(--text-warning)]',
  error: 'text-[var(--text-error)]',
}

export function UsageBar({
  left,
  paceLeft,
  tone,
  showUsed,
  className,
}: {
  left: number
  paceLeft: number | null
  tone: LeftTone
  showUsed: boolean
  className?: string
}) {
  const shown = shownPercent(left, showUsed)
  const tick = paceLeft === null ? null : showUsed ? 100 - paceLeft : paceLeft
  const label = paceLeft === null ? shown.text : `${shown.text}. ${paceTickText(paceLeft, showUsed)}`
  return (
    <div
      role="img"
      aria-label={label}
      title={paceLeft === null ? undefined : paceTickText(paceLeft, showUsed)}
      className={cn('relative h-[6px] rounded-[3px] bg-[var(--bar-track)]', className)}
    >
      {/* Width and position are data, so they are the only inline styles. */}
      <i
        className={cn('absolute inset-y-0 left-0 block rounded-[3px]', FILL_CLASS[tone])}
        style={{ width: `${shown.value}%` }}
      />
      {tick !== null && (
        <i
          className="absolute -top-[3px] block h-[12px] w-[2px] -translate-x-1/2 rounded-[1px] bg-[var(--tick)]"
          style={{ left: `${tick}%` }}
        />
      )}
    </div>
  )
}
