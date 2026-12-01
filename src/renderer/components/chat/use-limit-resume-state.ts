/**
 * The usage limit state of any chat (flag `limit_auto_resume`), read from the
 * backend on open and on every `limit-resume.changed`, so every client shows
 * the same band. `act` runs Resume now or Cancel auto-resume.
 */
import { useCallback, useEffect, useState } from 'react'
import type { LimitState } from '@shared/limit-resume'
import { createRendererLogger } from '../../logger'

const log = createRendererLogger('chat:limit-resume')

export function useLimitResumeState(sessionId: string | null | undefined) {
  const [state, setState] = useState<LimitState>({ kind: 'none' })
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)

  useEffect(() => {
    setState({ kind: 'none' })
    setNote(null)
    if (!sessionId) return
    const api = window.api.provider
    let live = true
    const read = () =>
      api
        .limitResumeGet(sessionId)
        .then((next) => {
          if (live) setState(next)
        })
        .catch((err: unknown) => log.warn('reading the Limited row failed', err))
    void read()
    // The event names the live id, which can differ from this chat's: re-read on any.
    const off = api.onEvent((event) => {
      if (event.type === 'limit-resume.changed') {
        setNote(null)
        void read()
      }
    })
    return () => {
      live = false
      off()
    }
  }, [sessionId])

  const act = useCallback(
    async (action: 'now' | 'cancel') => {
      if (!sessionId) return
      setBusy(true)
      setNote(null)
      try {
        const api = window.api.provider
        if (action === 'cancel') await api.limitResumeCancel(sessionId)
        else {
          const result = await api.limitResumeNow(sessionId)
          if (!result.ok) setNote(result.message)
        }
      } catch (err) {
        log.warn(`${action} of the auto-resume failed`, err)
        setNote(err instanceof Error ? err.message : String(err))
      } finally {
        setBusy(false)
      }
    },
    [sessionId],
  )

  return { state, busy, note, act }
}
