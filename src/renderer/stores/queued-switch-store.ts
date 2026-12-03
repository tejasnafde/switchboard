import { create } from 'zustand'

/** An account pick made while a turn ran: it applies when that turn ends. */
export interface QueuedSwitch {
  instanceId: string
  account: string
}

interface QueuedSwitchState {
  queued: Record<string, QueuedSwitch>
  queue: (sessionId: string, instanceId: string, account: string) => void
  cancel: (sessionId: string) => void
  /** Returns the switch to apply once the turn is not running, and forgets it. */
  take: (sessionId: string, running: boolean) => QueuedSwitch | undefined
}

export const useQueuedSwitchStore = create<QueuedSwitchState>((set, get) => ({
  queued: {},
  queue: (sessionId, instanceId, account) =>
    set((s) => ({ queued: { ...s.queued, [sessionId]: { instanceId, account } } })),
  cancel: (sessionId) =>
    set((s) => {
      if (!s.queued[sessionId]) return s
      const queued = { ...s.queued }
      delete queued[sessionId]
      return { queued }
    }),
  take: (sessionId, running) => {
    const pending = get().queued[sessionId]
    if (!pending || running) return undefined
    get().cancel(sessionId)
    return pending
  },
}))
