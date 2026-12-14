/**
 * What the scheduler will do about a chat's last usage limit, read from the
 * backend (`provider:limit-resume-outlook`, its `limit_resumes` row) on mount
 * and on every `limit-resume.changed`. A resume that is scheduled or done is
 * part of the row's headline (`usageLimitHeadline`); `LimitOutlookLine` is the
 * line under it that says why no resume will come.
 */
import { useEffect, useState } from 'react'
import { limitClock, limitOutlookText, type LimitOutlook } from '@shared/limit-resume'
import type { SettingsPageId } from '../settings/settings-rows'
import { createRendererLogger } from '../../logger'

const log = createRendererLogger('chat:limit-outlook')

export const limitLinkClass =
  'cursor-pointer border-0 bg-transparent p-0 text-[length:inherit] text-[var(--accent)] hover:underline focus-visible:underline'

/** The outlook of a chat's last limit row; null while unread, or for no chat. */
export function useLimitOutlook(sessionId: string | null): LimitOutlook | null {
  const [outlook, setOutlook] = useState<LimitOutlook | null>(null)

  useEffect(() => {
    if (!sessionId) return
    const api = window.api.provider
    let live = true
    const read = () =>
      api
        .limitResumeOutlook(sessionId)
        .then((next) => {
          if (live) setOutlook(next)
        })
        // An older remote backend has no such channel: the row shows no line.
        .catch((err: unknown) => log.warn('reading the limit outlook failed', err))
    void read()
    // The event names the live id, which can differ from this chat's: re-read on any.
    const off = api.onEvent((event) => {
      if (event.type === 'limit-resume.changed') void read()
    })
    return () => {
      live = false
      off()
    }
  }, [sessionId])

  return sessionId ? outlook : null
}

export function LimitOutlookLine({ outlook }: { outlook: LimitOutlook }) {
  return (
    <div data-testid="limit-outlook" className="text-[12px] text-[var(--text-secondary)] [text-wrap:pretty]">
      {limitOutlookText(outlook, limitClock)}
      {outlook.kind === 'off' && (
        <>
          {' '}
          <button
            type="button"
            className={limitLinkClass}
            onClick={() =>
              window.dispatchEvent(new CustomEvent<SettingsPageId>('sb-open-settings', { detail: 'accounts' }))
            }
          >
            Open Settings
          </button>
        </>
      )}
    </div>
  )
}

export function cancelLimitResume(sessionId: string): void {
  void window.api.provider
    .limitResumeCancel(sessionId)
    .catch((err: unknown) => log.warn('cancelling the auto-resume failed', err))
}
