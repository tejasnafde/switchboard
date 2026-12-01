/**
 * What a client can do with a message the backend holds until the running
 * turn ends: send it now (steer it into the running turn), take it back
 * (cancel, and put its text in the composer), or resume a held queue.
 * A `local` entry is held by this renderer (services/held-sends): taking it
 * back drops it here. Used by the bubble footer (QueuedTurnBar) and the
 * composer's queued row (QueuedFollowUps).
 */
import { useDraftStore } from '../stores/draft-store'
import { focusComposer } from './composer-registry'
import { cancelHeldSend } from './held-sends'
import { createRendererLogger } from '../logger'

const log = createRendererLogger('chat:queued-turn')

export type QueuedTurnAction = 'promote' | 'cancel' | 'resume'

/** Runs `action` and returns the message to show when it fails, else null. */
export async function runQueuedTurnAction(
  sessionId: string,
  messageId: string,
  action: QueuedTurnAction,
  local: boolean,
): Promise<string | null> {
  if (local && action === 'cancel') {
    cancelHeldSend(sessionId, messageId)
    return null
  }
  try {
    const api = window.api.provider
    if (action === 'resume') {
      const resumed = await api.resumeQueuedTurns(sessionId)
      return resumed.ok ? null : (resumed.message ?? 'Nothing is held for this chat.')
    }
    const result =
      action === 'promote'
        ? await api.promoteQueuedTurn(sessionId, messageId)
        : await api.cancelQueuedTurn(sessionId, messageId)
    if (!result.ok) return result.message
    if (action === 'cancel') {
      useDraftStore.getState().appendDraft(sessionId, result.turn.text)
      focusComposer(sessionId)
    }
    return null
  } catch (err) {
    log.warn(`${action} of queued message ${messageId} failed`, err)
    return err instanceof Error ? err.message : String(err)
  }
}
