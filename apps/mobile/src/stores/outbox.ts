/**
 * The send queue: the ONLY send path, not a fallback for the offline case.
 *
 * A queue used only on a KNOWN failure still loses the ambiguous cases, which
 * on a phone are the common ones - a socket that looks open but is not, a
 * reconnect in flight, a turn still running. One path makes those ordinary and
 * exercises the handling on every send.
 *
 * Publishes optimistically and writes durably behind that, so the composer
 * clears on the tap frame. A failed write rolls the message back out.
 */
import { waitsForIdle } from '@shared/turn-delivery'
import { create } from 'zustand'
import { createLogger } from '@shared/logger'
import { echoMessageId, type RuntimeMode } from '@shared/provider-events'
import {
  deliveryAction,
  deliveryFailureDisposition,
  markRejected,
  nextDeliverablePerThread,
  queuedBubbleExists,
  removeAcceptedOrigin,
  retryDelayMs,
  selectRejectedForEdit,
  type QueuedMessage,
  queuedTurnBody,
} from '../lib/outbox-model'
import { deleteQueued, loadQueued, removeQueued, saveQueued } from '../lib/outbox-storage'
import { getClient } from './connections'
import { chatCacheReady, useChatStore, threadKey } from './chat'
import { prepareMobileHandoffTurn } from '../lib/handoff-turn'
import { submitQueuedTurn } from '../lib/outbox-delivery'

const log = createLogger('store:outbox')

interface OutboxState {
  messages: QueuedMessage[]
  /** Message the user has reopened in the composer; held back from delivery. */
  editingId: string | null
  setEditing: (messageId: string | null) => void
}

export const useOutboxStore = create<OutboxState>((set) => ({
  messages: [],
  editingId: null,
  setEditing: (messageId) => set({ editingId: messageId }),
}))

/** Earliest retry per message. Runtime only: a restart starts from zero. */
const retryNotBefore = new Map<string, number>()

/** Chats still opening or switching provider (thread keys). Runtime only. */
const heldThreads = new Set<string>()

/** Hold a chat's messages until its open or provider switch ends. */
export function holdThread(connectionId: string, threadId: string): void {
  heldThreads.add(threadKey(connectionId, threadId))
}

/** The wait ended: send what it held. */
export function releaseThread(connectionId: string, threadId: string): void {
  if (heldThreads.delete(threadKey(connectionId, threadId))) void drain()
}

/**
 * Take messages back out of the queue after a failed open or switch. Only
 * ones never attempted: they were held from the moment they were queued.
 */
export async function withdrawQueued(messageIds: readonly string[]): Promise<QueuedMessage[]> {
  const taken = useOutboxStore
    .getState()
    .messages.filter((m) => messageIds.includes(m.messageId) && m.attempts === 0 && !m.deliveryState)
  if (taken.length === 0) return []
  useOutboxStore.setState((s) => ({ messages: s.messages.filter((m) => !taken.includes(m)) }))
  const deleted = await Promise.allSettled(taken.map((m) => deleteQueued(m.messageId)))
  // One still on disk would go out at the next launch: keep it queued rather than return it too.
  const stuck = taken.filter((_, i) => deleted[i].status === 'rejected')
  if (stuck.length > 0) {
    log.warn(`could not withdraw ${stuck.length} held message(s); they stay queued`)
    useOutboxStore.setState((s) => ({ messages: [...s.messages, ...stuck] }))
    void drain()
  }
  return taken.filter((m) => !stuck.includes(m))
}

/** Messages the user is still waiting on for a given thread, oldest first. */
export function queuedFor(connectionId: string, threadId: string): QueuedMessage[] {
  return useOutboxStore.getState().messages.filter((m) => m.connectionId === connectionId && m.threadId === threadId)
}

/** Resolves once durable. The store updates synchronously so the composer can
 *  clear; a rejection means the message was rolled back out. */
export async function enqueue(message: QueuedMessage): Promise<void> {
  useOutboxStore.setState((s) => ({ messages: [...s.messages, message] }))
  try {
    await saveQueued(message)
  } catch (err) {
    useOutboxStore.setState((s) => ({ messages: s.messages.filter((m) => m !== message) }))
    throw err
  }
  void drain()
}

async function forget(messageId: string): Promise<void> {
  retryNotBefore.delete(messageId)
  useOutboxStore.setState((s) => ({ messages: s.messages.filter((m) => m.messageId !== messageId) }))
  await removeQueued(messageId)
}

async function finishAccepted(message: QueuedMessage): Promise<void> {
  const client = getClient(message.connectionId)
  if (!client) throw new Error('Backend not connected during acceptance cleanup')
  if (message.pendingHandoff) await client.setPendingHandoff(message.threadId, null)
  // No rename here. The backend titles a new chat inside the same transaction
  // that accepts its first turn, and it sends that title back on the accepted
  // turn. A rename from this phone has no such guard, so it would overwrite a
  // title another client set while this send was in flight.
  await forget(message.messageId)
}

/** A canonical echo proves acceptance even if the RPC acknowledgement was lost. */
export async function acknowledgeAcceptedOrigin(
  connectionId: string,
  threadId: string,
  origin: string,
): Promise<boolean> {
  const reconciled = removeAcceptedOrigin(useOutboxStore.getState().messages, connectionId, threadId, origin)
  if (!reconciled.accepted) return false
  await finishAccepted(reconciled.accepted)
  return true
}

/** User-confirmed recovery for a provider call whose outcome cannot be proven.
 * The backend resolves the durable blocker before the local record is removed,
 * so a dropped response leaves the user able to repeat this action safely. */
export async function abandonAmbiguous(
  messageId: string,
): Promise<{ message: QueuedMessage; status: 'abandoned' | 'completed' }> {
  const message = useOutboxStore
    .getState()
    .messages.find((candidate) => candidate.messageId === messageId && candidate.deliveryState === 'ambiguous')
  if (!message) throw new Error('Unconfirmed message is no longer queued')
  const client = getClient(message.connectionId)
  if (!client) throw new Error('Backend not connected')
  const result = await client.resolveTurn({
    version: 1,
    threadId: message.threadId,
    origin: message.messageId,
    action: 'abandon',
  })
  if (result.status !== 'abandoned' && result.status !== 'completed') {
    throw new Error(result.reason)
  }
  await forget(message.messageId)
  return { message, status: result.status }
}

export function openRejectedForEdit(messageId: string): QueuedMessage | null {
  const message = selectRejectedForEdit(useOutboxStore.getState().messages, messageId)
  if (!message) return null
  useOutboxStore.setState({ editingId: messageId })
  return message
}

export async function completeRejectedEdit(messageId: string): Promise<void> {
  await forget(messageId)
  useOutboxStore.setState((state) => ({
    editingId: state.editingId === messageId ? null : state.editingId,
  }))
}

/** Restore anything left over from a previous run. */
export async function hydrateOutbox(): Promise<void> {
  const messages = await loadQueued()
  if (messages.length === 0) return
  log.info(`restored ${messages.length} unsent message(s)`)
  useOutboxStore.setState({ messages })
  await chatCacheReady
  for (const message of messages) {
    const key = threadKey(message.connectionId, message.threadId)
    const bubbleId = echoMessageId(message.messageId)
    const itemIds = useChatStore.getState().threads[key]?.items.map((item) => item.id) ?? []
    if (queuedBubbleExists(itemIds, bubbleId)) continue
    const shown = queuedTurnBody(message)
    useChatStore.getState().addUserMessage(
      key,
      shown.displayBody,
      message.images?.map((image) => image.url),
      bubbleId,
      shown.pillsMeta,
    )
  }
  void drain()
}

let draining = false
/** A drain asked for while one runs: its pass may already have skipped a message (a hold just released). */
let drainAgain = false
let retryTimer: ReturnType<typeof setTimeout> | null = null

/**
 * Deliver everything deliverable, oldest first within each thread.
 *
 * Serial per thread: firing the second while the first is in flight lets them
 * land out of order. Loops until a pass makes no progress, so three messages
 * typed offline all go out when signal returns rather than one.
 */
export async function drain(): Promise<void> {
  if (draining) {
    drainAgain = true
    return
  }
  draining = true
  try {
    do {
      drainAgain = false
      // Tracks messages ATTEMPTED, not queue length: one enqueued mid-delivery
      // keeps the length flat, and a length check would never try it.
      const attempted = new Set<string>()
      for (;;) {
        const heads = nextPerThread().filter((m) => !attempted.has(m.messageId))
        if (heads.length === 0) break
        for (const message of heads) {
          attempted.add(message.messageId)
          await deliver(message)
        }
      }
    } while (drainAgain)
  } finally {
    draining = false
    scheduleRetry()
  }
}

/** Without this, a retryable failure on a socket that STAYS up parks the
 *  message until a reconnect, a foreground, or the user opening that thread.
 *  Only arms for messages that actually failed; the drain loop covers the rest. */
function scheduleRetry(): void {
  if (retryTimer) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
  const waits = [...retryNotBefore.values()]
  if (waits.length === 0) return
  const soonest = Math.min(...waits)
  const delay = Math.max(250, soonest - Date.now())
  retryTimer = setTimeout(() => {
    retryTimer = null
    void drain()
  }, delay)
  ;(retryTimer as { unref?: () => void }).unref?.()
}

/** The head of each thread's queue, since only that one is eligible. */
function nextPerThread(): QueuedMessage[] {
  return nextDeliverablePerThread(useOutboxStore.getState().messages)
}

/** True when the backend holds a queued turn itself (`delivery: 'queue'`). */
function backendQueues(client: ReturnType<typeof getClient>): boolean {
  return client?.supportsCapability('turn_queue_v1') === true
}

async function deliver(message: QueuedMessage): Promise<void> {
  const client = getClient(message.connectionId)
  const chat = useChatStore.getState()
  const thread = chat.threads[threadKey(message.connectionId, message.threadId)]
  // Waits for the turn to end: OpenCode always does, Claude and Codex only
  // when the user queued it. A backend with turn_queue_v1 does the waiting.
  const wantsQueue = waitsForIdle(
    thread?.provider,
    thread?.status === 'running',
    message.whenIdle ? 'queue' : 'steer',
    thread?.canSteer,
  )
  const action = deliveryAction({
    // `isConnected`, not `isAlive`: the latter stays true through a reconnect,
    // so a send with the radio off sat pending for the 200s provider timeout
    // and blocked the queue behind it.
    connected: client?.transport.isConnected?.() ?? client !== undefined,
    // A backend with turn_queue_v1 holds a queued message itself, so it goes
    // out at once. Only an older backend needs the phone to wait: OpenCode
    // cannot take a mid-turn message, and a queued one would be steered.
    threadBusy: wantsQueue && !backendQueues(client),
    // Always true today: the thread row is never removed by the app.
    threadExists: true,
    editing: useOutboxStore.getState().editingId === message.messageId,
    holding: heldThreads.has(threadKey(message.connectionId, message.threadId)),
    nowMs: Date.now(),
    retryNotBeforeMs: retryNotBefore.get(message.messageId) ?? 0,
  })
  if (action === 'wait') return
  if (action === 'drop' || !client) {
    if (action === 'drop') await forget(message.messageId)
    return
  }

  let providerAccepted = false
  try {
    const delivered = await submitQueuedTurn(message, {
      prepare: (queued) => prepareMobileHandoffTurn(client, queued.threadId, queuedTurnBody(queued).providerText),
      persist: async (prepared) => {
        useOutboxStore.setState((state) => ({
          messages: state.messages.map((candidate) =>
            candidate.messageId === prepared.messageId ? prepared : candidate,
          ),
        }))
        await saveQueued(prepared)
      },
      send: (prepared) =>
        client.submitTurn({
          version: 1,
          threadId: prepared.threadId,
          origin: prepared.messageId,
          providerText: prepared.providerText ?? queuedTurnBody(prepared).providerText,
          displayBody: queuedTurnBody(prepared).displayBody,
          pillsMeta: queuedTurnBody(prepared).pillsMeta,
          images: prepared.images,
          runtimeMode: prepared.runtimeMode as RuntimeMode | undefined,
          autoTitleText: prepared.titleCandidate,
          ...(wantsQueue && backendQueues(client) ? { delivery: 'queue' as const } : {}),
        }),
    })
    const prepared = delivered.message
    if (delivered.disposition === 'accepted') {
      providerAccepted = true
      await finishAccepted(prepared)
      return
    }
    if ((delivered.disposition === 'rejected' && !delivered.retryable) || delivered.disposition === 'conflict') {
      await preserveRejected(prepared, delivered.reason ?? 'Backend refused the message', chat)
      return
    }
    await preserveForRetry(prepared, delivered.disposition === 'ambiguous')
  } catch (err) {
    const disposition = deliveryFailureDisposition(providerAccepted, err)
    if (disposition === 'reject') {
      const current = currentQueued(message) ?? message
      await preserveRejected(current, err instanceof Error ? err.message : String(err), chat)
      return
    }
    if (disposition === 'cleanup-retry') {
      log.warn('provider accepted queued message; retrying handoff cleanup', err)
    }
    await preserveForRetry(currentQueued(message) ?? message, true)
  }
}

function currentQueued(message: QueuedMessage): QueuedMessage | undefined {
  return useOutboxStore
    .getState()
    .messages.find(
      (candidate) =>
        candidate.connectionId === message.connectionId &&
        candidate.threadId === message.threadId &&
        candidate.messageId === message.messageId,
    )
}

async function preserveForRetry(message: QueuedMessage, ambiguous: boolean): Promise<void> {
  const attempts = message.attempts + 1
  retryNotBefore.set(message.messageId, Date.now() + retryDelayMs(attempts))
  const updated: QueuedMessage = {
    ...message,
    attempts,
    deliveryState: ambiguous ? 'ambiguous' : undefined,
  }
  useOutboxStore.setState((state) => ({
    messages: state.messages.map((candidate) => (candidate.messageId === message.messageId ? updated : candidate)),
  }))
  await saveQueued(updated).catch((error: unknown) => log.warn('could not persist a retry count', error))
}

async function preserveRejected(
  message: QueuedMessage,
  reason: string,
  chat: ReturnType<typeof useChatStore.getState>,
): Promise<void> {
  const blocked = markRejected(message, new Error(reason))
  retryNotBefore.delete(message.messageId)
  useOutboxStore.setState((state) => ({
    messages: state.messages.map((candidate) => (candidate.messageId === message.messageId ? blocked : candidate)),
  }))
  await saveQueued(blocked).catch((storageError: unknown) =>
    log.warn('could not persist a rejected queued message', storageError),
  )
  log.warn('backend refused a queued message; preserving it for editing', reason)
  chat.ingest(message.connectionId, {
    type: 'error',
    threadId: message.threadId,
    message: `Message not sent: ${reason}`,
  })
}
