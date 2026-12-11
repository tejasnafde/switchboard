/**
 * Per-machine approval card for first-time web browsers attempting to connect
 * to this desktop or any connected remote headless server.
 *
 * Leads with the cryptographic browser key fingerprint (verified against the
 * ticket and challenge signature) and explicitly labels the browser-supplied
 * device name as reported metadata.
 */
import { useEffect, useState } from 'react'
import type { PendingBrowserApproval } from '@shared/web-auth'
import { useMachineStore } from '../stores/machine-store'
import { createRendererLogger } from '../logger'

const log = createRendererLogger('web-access:approval-card')

interface TaggedPendingApproval extends PendingBrowserApproval {
  machineId: string
}

export function BrowserApprovalHost() {
  const [byMachine, setByMachine] = useState<Record<string, PendingBrowserApproval[]>>({})
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const machines = useMachineStore((s) => s.machines)

  useEffect(() => {
    if (!window.api?.webAccess) return
    let live = true
    const loadFor = (machineId: string) => {
      window.api.webAccess
        .pendingApprovals(machineId)
        .then((list) => {
          if (live) setByMachine((prev) => ({ ...prev, [machineId]: list }))
        })
        .catch((err: unknown) => log.warn(`could not read pending browser approvals for ${machineId}`, err))
    }

    loadFor('local')
    window.api.machines
      ?.getStatuses()
      .then((statuses) => {
        if (!live) return
        for (const [id, info] of Object.entries(statuses)) {
          if (info.status === 'connected') loadFor(id)
        }
      })
      .catch((err: unknown) => log.warn('could not read remote machine statuses for browser approvals', err))

    const unsubPending = window.api.webAccess.onPendingChanged((list, machineId) => {
      if (live) setByMachine((prev) => ({ ...prev, [machineId]: list }))
    })
    const unsubStatus = window.api.machines?.onStatus((machineId, status) => {
      if (!live) return
      if (status === 'connected') {
        loadFor(machineId)
      } else {
        setByMachine((prev) => {
          if (!(machineId in prev)) return prev
          const next = { ...prev }
          delete next[machineId]
          return next
        })
      }
    })
    return () => {
      live = false
      unsubPending()
      unsubStatus?.()
    }
  }, [])

  const pending: TaggedPendingApproval[] = Object.entries(byMachine).flatMap(([machineId, list]) =>
    list.map((item) => ({ ...item, machineId })),
  )

  if (pending.length === 0) return null
  const current = pending[0]
  const targetMachineLabel =
    current.machineId === 'local'
      ? 'this computer'
      : (machines.find((m) => m.id === current.machineId)?.name ?? current.machineId)
  const itemKey = `${current.machineId}:${current.browserKeyId}`

  const act = async (approve: boolean) => {
    setBusyKey(itemKey)
    try {
      if (approve) {
        await window.api.webAccess.approveBrowser(current.browserKeyId, current.machineId)
      } else {
        await window.api.webAccess.denyBrowser(current.browserKeyId, current.machineId)
      }
      const next = await window.api.webAccess.pendingApprovals(current.machineId)
      setByMachine((prev) => ({ ...prev, [current.machineId]: next }))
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
      className="fixed bottom-4 right-4 z-[2100] w-[350px] rounded-[10px] border border-[var(--border)] bg-[var(--bg-surface)] p-3.5 shadow-[0_8px_24px_rgba(0,0,0,0.35)]"
    >
      <div className="text-[13px] font-[600] text-[var(--text-primary)]">Approve browser key?</div>
      <div className="mt-2 rounded-[6px] border border-[var(--border)] bg-[var(--bg-secondary)] px-2.5 py-2">
        <div className="text-[10.5px] font-[500] text-[var(--text-muted)]">Browser key fingerprint</div>
        <div className="mt-0.5 font-mono text-[14px] font-[600] tracking-wider text-[var(--text-primary)]">
          {current.fingerprint}
        </div>
      </div>
      <p className="mt-2 text-[12px] leading-[1.45] text-[var(--text-secondary)]">
        Requests chat-only access to <span className="font-[500] text-[var(--text-primary)]">{targetMachineLabel}</span>{' '}
        (never terminal or admin).
      </p>
      <div className="mt-1 text-[11.5px] text-[var(--text-muted)]">Reported name: {current.label}</div>
      {pending.length > 1 && (
        <div className="mt-1.5 text-[11px] text-[var(--text-muted)]">+{pending.length - 1} more waiting</div>
      )}
      <div className="mt-3 flex items-center justify-end gap-2">
        <button
          type="button"
          disabled={busyKey === itemKey}
          onClick={() => void act(false)}
          className="rounded-[6px] bg-[var(--color-destructive-fill)] px-3 py-1.5 text-[12px] font-[500] text-white disabled:opacity-50"
        >
          Deny
        </button>
        <button
          type="button"
          disabled={busyKey === itemKey}
          onClick={() => void act(true)}
          className="rounded-[6px] bg-[var(--color-primary-fill)] px-3 py-1.5 text-[12px] font-[500] text-white disabled:opacity-50"
        >
          Approve key
        </button>
      </div>
    </div>
  )
}
