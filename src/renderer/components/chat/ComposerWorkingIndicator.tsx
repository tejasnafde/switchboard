/**
 * The composer toolbar's live indicator: a breathing dot and what the chat is
 * doing. While a turn runs it also shows the elapsed time and a Stop button.
 * The status region announces the word once; the ticking time is hidden from
 * screen readers so it is not read out every second.
 */
import { useEffect, useState } from 'react'
import { Button } from '../ui/button'
import { formatElapsed, noteTurnRunning, watchStoppedTurns } from '../../services/turn-elapsed'

export type ComposerActivity = 'working' | 'sending' | 'creating'

const ACTIVITY_LABEL: Record<ComposerActivity, string> = {
  working: 'Working',
  sending: 'Sending',
  creating: 'Creating the chat',
}

export function ComposerWorkingIndicator({
  sessionId,
  activity,
  onStop,
}: {
  sessionId: string | null
  activity: ComposerActivity
  /** Shown only while a turn runs. */
  onStop?: () => void
}) {
  const timed = activity === 'working' && sessionId !== null
  const start = sessionId ? noteTurnRunning(sessionId, timed) : null
  const now = useNow(timed)
  useEffect(watchStoppedTurns, [])

  return (
    <span data-composer-working={activity} className="inline-flex h-[24px] shrink-0 items-center gap-[8px]">
      <span className="inline-flex h-[24px] items-center gap-[6px] whitespace-nowrap px-[2px] text-[var(--text-secondary)]">
        <span aria-hidden className="sb-working-dot h-[6px] w-[6px] shrink-0 rounded-full bg-[var(--accent)]" />
        {/* Below the last toolbar step only the dot and Stop fit; the word stays for screen readers. */}
        <span role="status" className="@max-[400px]/toolbar:sr-only">
          {ACTIVITY_LABEL[activity]}
        </span>
        {start !== null && (
          <span
            aria-hidden
            data-composer-elapsed
            className="tabular-nums text-[var(--text-primary)] @max-[400px]/toolbar:hidden"
          >
            {formatElapsed(now - start)}
          </span>
        )}
      </span>
      {activity === 'working' && onStop && (
        <Button
          variant="outline"
          onClick={onStop}
          aria-label="Stop"
          title="Stop the current turn (⌘⌫)"
          className="h-[24px] gap-[5px] rounded-[6px] px-[8px] text-[11px] font-[400] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <span aria-hidden className="inline-block h-[7px] w-[7px] rounded-[1px] bg-current" />
          Stop
        </Button>
      )}
    </span>
  )
}

/** `Date.now()`, refreshed once a second while `ticking`. */
function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!ticking) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [ticking])
  return now
}
