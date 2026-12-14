/**
 * The line under a chat's last usage limit row: will the chat resume by
 * itself at the reset, why not, or when it did. Read from the backend
 * (`provider:limit-resume-outlook`, the scheduler's `limit_resumes` row) on
 * mount and on every `limit-resume.changed`.
 */
import { useEffect, useState } from 'react'
import { limitOutlookText, type LimitOutlook } from '@shared/limit-resume'
import type { SettingsPageId } from '../settings/settings-rows'
import { createRendererLogger } from '../../logger'

const log = createRendererLogger('chat:limit-outlook')

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })

const linkClass = 'ml-1 cursor-pointer border-0 bg-transparent p-0 text-[12px] text-[var(--accent)] hover:underline'

export function LimitOutlookLine({ sessionId }: { sessionId: string }) {
  const [outlook, setOutlook] = useState<LimitOutlook | null>(null)

  useEffect(() => {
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

  if (!outlook) return null
  return (
    <div data-testid="limit-outlook" className="mt-1 text-[12px] text-[var(--text-muted)]" aria-live="polite">
      {limitOutlookText(outlook, clock)}
      {outlook.kind === 'resumes' && (
        <button
          type="button"
          className={linkClass}
          onClick={() =>
            void window.api.provider
              .limitResumeCancel(sessionId)
              .catch((err: unknown) => log.warn('cancelling the auto-resume failed', err))
          }
        >
          Cancel
        </button>
      )}
      {outlook.kind === 'off' && (
        <button
          type="button"
          className={linkClass}
          onClick={() =>
            window.dispatchEvent(new CustomEvent<SettingsPageId>('sb-open-settings', { detail: 'accounts' }))
          }
        >
          Open setting
        </button>
      )}
    </div>
  )
}
