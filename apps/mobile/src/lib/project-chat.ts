/**
 * Starts a chat in a project's own checkout and queues its first message: the
 * New chat screen's parent-checkout path, also used by "Triage an issue". The
 * project need not be in the phone's project list.
 */
import { generateTitle } from '@shared/auto-title'
import { providerKindFor } from '@shared/types'
import type { SwitchboardClient } from './api'
import type { ParentCheckoutRequest, ParentCheckoutResult } from './new-session-creation'
import { buildTurn } from './turn-submit'
import { threadKey, useChatStore } from '../stores/chat'
import { enqueue } from '../stores/outbox'
import { usePrefsStore } from '../stores/prefs'

export async function startProjectChat(
  client: Pick<SwitchboardClient, 'createConversation' | 'startSession'>,
  connectionId: string,
  request: ParentCheckoutRequest,
): Promise<ParentCheckoutResult> {
  const requestProvider = request.provider.kind ?? providerKindFor(request.conversation.agentType)
  const runtimeMode = request.provider.runtimeMode ?? 'sandbox'
  await client.createConversation({
    id: request.conversation.id,
    projectPath: request.projectPath,
    agentType: request.conversation.agentType,
  })
  await client.startSession({
    threadId: request.conversation.id,
    provider: requestProvider,
    cwd: request.projectPath,
    runtimeMode,
    instanceId: request.provider.instanceId,
    model: request.provider.model,
  })

  const key = threadKey(connectionId, request.conversation.id)
  useChatStore.getState().setRuntimeMode(key, runtimeMode)
  if (request.firstMessage) {
    const turn = buildTurn({
      connectionId,
      threadId: request.conversation.id,
      text: request.firstMessage,
      runtimeMode,
      titleCandidate: generateTitle(request.firstMessage),
    })
    useChatStore.getState().addUserMessage(key, request.firstMessage, undefined, turn.bubbleId)
    enqueue(turn.queued).catch((err: unknown) => {
      useChatStore.getState().removeUserMessage(key, turn.bubbleId)
      usePrefsStore.getState().rememberDraft(key, request.firstMessage ?? '')
      useChatStore.getState().ingest(connectionId, {
        type: 'error',
        threadId: request.conversation.id,
        message: err instanceof Error ? err.message : String(err),
      })
    })
  }
  return {
    creationId: request.creationId,
    threadId: request.conversation.id,
    projectPath: request.projectPath,
    title: request.projectName,
  }
}
