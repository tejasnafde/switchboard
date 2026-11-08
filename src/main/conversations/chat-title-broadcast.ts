/**
 * Telling every client what a chat is called now.
 *
 * The title an accepted turn reports is the title as of that turn, and the
 * event stream is replayed after a reconnect, so a client cannot tell a
 * replayed old title from a current one. This broadcast can be told apart: it
 * is sent at the moment of the change and says what the chat is called now, so
 * the last one a client sees is the current one.
 */
import { AppChannels } from '@shared/ipc-channels'
import type { ConversationTitledEvent } from '@shared/chat-titles'
import type { BackendHost } from '../backend/host'
import { getConversationTitleState, resolveRootThreadId } from '../db/database'

export type TitleBroadcastHost = Pick<BackendHost, 'emit'>

/** Reads the chat's title back out and sends it. Does nothing when the chat has no row. */
export function broadcastConversationTitle(host: TitleBroadcastHost, id: string): void {
  const state = getConversationTitleState(id)
  if (!state) return
  const event: ConversationTitledEvent = {
    conversationId: resolveRootThreadId(id),
    title: state.title,
    source: state.source,
    pending: state.requestId !== null,
  }
  host.emit(AppChannels.CONVERSATION_TITLED, event)
}
