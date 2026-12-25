/**
 * Settles a chat whose linked pull request changed to merged. A link change
 * to merged is seen once, so a settle that throws (a busy database, say) is
 * tried again a few times after a delay; each try re-reads the chat and the
 * rule, so a chat that was settled meanwhile is left alone.
 *
 * A chat busy at the merge is tried again when its turn ends: an agent that
 * merges a PR, or watches it merge, is always mid-turn then. A user message
 * after the merge ends both, as it clears a settled chat.
 */
import { shouldAutoSettle } from '@shared/chat-settle'
import type { RuntimeEvent } from '@shared/provider-events'
import type { PrState } from '@shared/pull-requests'
import { createMainLogger } from '../logger'

const log = createMainLogger('pr:settle-on-merge')

/** Delays before each retry of a settle that threw. */
export const SETTLE_RETRY_DELAYS_MS = [2_000, 10_000, 60_000] as const

export interface SettleCandidate {
  id: string
  settledAt: number | null
  linkedStates: readonly (PrState | null)[]
  hasChildren: boolean
}

export interface SettleOnMergeDeps {
  /** The chat's root row, or null when it is gone. */
  readChat: (chatId: string) => SettleCandidate | null
  rootOf: (threadId: string) => string
  busy: (threadId: string) => boolean
  needsUser: (threadId: string) => boolean
  /** Stores the settle and tells clients; false when the chat has no row. */
  store: (id: string, settledAt: number, prNumber: number) => boolean
  retryDelaysMs?: readonly number[]
}

export interface SettleOnMerge {
  settle: (chatId: string, prNumber: number) => void
  /** Every runtime event: a turn end tries a waiting chat, a user message drops it. */
  onEvent: (event: RuntimeEvent) => void
  /** Drops every pending retry (the host or registry went away). */
  cancel: () => void
}

export function createSettleOnMerge(deps: SettleOnMergeDeps): SettleOnMerge {
  const delays = deps.retryDelaysMs ?? SETTLE_RETRY_DELAYS_MS
  const pending = new Map<string, ReturnType<typeof setTimeout>>()
  /** Root chats busy when their PR merged, with its number. */
  const waiting = new Map<string, number>()

  const attempt = (chatId: string, prNumber: number, tryIndex: number): void => {
    pending.delete(chatId)
    try {
      const row = deps.readChat(chatId)
      if (row && deps.busy(row.id)) {
        waiting.set(row.id, prNumber)
        return
      }
      if (
        !row ||
        !shouldAutoSettle({
          state: 'merged',
          busy: false,
          needsUser: deps.needsUser(row.id),
          settledAt: row.settledAt,
          linkedStates: row.linkedStates,
          hasChildren: row.hasChildren,
        })
      ) {
        if (tryIndex > 0) log.info('a merged pull request no longer settles its chat', { chatId, number: prNumber })
        return
      }
      if (deps.store(row.id, Date.now(), prNumber)) {
        log.info('settled a chat whose linked pull request merged', { chatId: row.id, number: prNumber, tryIndex })
      }
    } catch (err) {
      const delay = delays[tryIndex]
      log.warn('settling a chat after its pull request merged failed', {
        chatId,
        number: prNumber,
        tryIndex,
        retryInMs: delay ?? null,
        err: String(err),
      })
      if (delay === undefined) return
      const timer = setTimeout(() => attempt(chatId, prNumber, tryIndex + 1), delay)
      timer.unref?.()
      pending.set(chatId, timer)
    }
  }

  return {
    settle: (chatId, prNumber) => {
      const timer = pending.get(chatId)
      if (timer) clearTimeout(timer)
      attempt(chatId, prNumber, 0)
    },
    onEvent: (event) => {
      if (waiting.size === 0 && pending.size === 0) return
      const ended = event.type === 'turn.completed' || (event.type === 'status' && event.status === 'idle')
      if (!ended && event.type !== 'user.message') return
      const chatId = deps.rootOf(event.threadId)
      const prNumber = waiting.get(chatId)
      if (event.type === 'user.message') {
        clearTimeout(pending.get(chatId))
        pending.delete(chatId)
        waiting.delete(chatId)
      } else if (prNumber !== undefined) {
        waiting.delete(chatId)
        attempt(chatId, prNumber, 0)
      }
    },
    cancel: () => {
      waiting.clear()
      for (const timer of pending.values()) clearTimeout(timer)
      pending.clear()
    },
  }
}
