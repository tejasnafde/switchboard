/**
 * Per-machine approval card for first-time web browsers attempting to connect.
 * Shown globally over the desktop workspace whenever an unapproved browser key
 * presents a valid broker ticket, letting the owner verify the fingerprint and
 * approve or deny immediately.
 */
import { useEffect, useState } from 'react'
import type { PendingBrowserApproval } from '@shared/web-auth'
import { createRendererLogger } from '../logger'

const log = createRendererLogger('web-access:approval-card')

export function BrowserApprovalHost() {
  const [pending, setPending] = useState<PendingBrowserApproval[]>([])
  const [busyKey, setBusyKey] = useState<string | null>(null)

  useEffect(() => {
    if (!window.api?.webAccess) return
    let live = true
    window.api.webAccess
      .pendingApprovals()
      .then((list) => {
        if (live) setPending(list)
      })
      .catch((err: unknown) => log.warn('could not read pending browser approvals', err))
    const unsub = window.api.webAccess.onPendingChanged((list) => {
      if (live) setPending(list)
    })
    return () => {
      live = false
      unsub()
    }
  }, [])

  if (pending.length === 0) return null
  const current = pending[0]

  const act = async (approve: boolean) => {
    setBusyKey(current.browserKeyId)
    try {
      if (approve) {
        await window.api.webAccess.approveBrowser(current.browserKeyId)
      } else {
        await window.api.webAccess.denyBrowser(current.browserKeyId)
      }
      const next = await window.api.webAccess.pendingApprovals()
      setPending(next)
    } catch (err) {
      log.warn('browser approval action failed', err)
    } finally {
      setBusyKey(null)
    }
  }

  return (
    <div
      role="dialog"
      aria-label="Approve new web browser"
      className="fixed bottom-4 right-4 z-[2100] w-[340px] rounded-[10px] border border-[var(--border)] bg-[var(--bg-surface)] p-3.5 shadow-[0_8px_24px_rgba(0,0,0,0.35)]"
    >
      <div className="text-[13px] font-[600] text-[var(--text-primary)]">Approve new browser?</div>
      <p className="mt-1 text-[12px] leading-[1.45] text-[var(--text-secondary)]">
        <span className="font-[500] text-[var(--text-primary)]">{current.label}</span> wants to connect to this machine
        with chat access only (never terminal or admin).
      </p>
      <div className="mt-2 rounded-[6px] border border-[var(--border)] bg-[var(--bg-secondary)] px-2.5 py-1.5">
        <div className="text-[10.5px] text-[var(--text-muted)]">Browser key fingerprint</div>
        <div className="font-mono text-[12.5px] tracking-wide text-[var(--text-primary)]">{current.fingerprint}</div>
      </div>
      {pending.length > 1 && (
        <div className="mt-1.5 text-[11px] text-[var(--text-muted)]">+{pending.length - 1} more waiting</div>
      )}
      <div className="mt-3 flex items-center justify-end gap-2">
        <button
          type="button"
          disabled={busyKey === current.browserKeyId}
          onClick={() => void act(false)}
          className="rounded-[6px] bg-[var(--color-destructive-fill)] px-3 py-1.5 text-[12px] font-[500] text-white disabled:opacity-50"
        >
          Deny
        </button>
        <button
          type="button"
          disabled={busyKey === current.browserKeyId}
          onClick={() => void act(true)}
          className="rounded-[6px] bg-[var(--color-primary-fill)] px-3 py-1.5 text-[12px] font-[500] text-white disabled:opacity-50"
        >
          Approve browser
        </button>
      </div>
    </div>
  )
}
