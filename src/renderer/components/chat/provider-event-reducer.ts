import { agentLabel as agentLabelFor } from '@shared/types'
import type { RuntimeEvent } from '@shared/provider-events'
import {
  splitSyntheticUserText,
  taskNotificationText,
  transcriptShowsTaskNotification,
} from '@shared/synthetic-message'
import { applyContentText, type ContentChunk } from '@shared/content-stream'
import { fileDiffRowId, toolInputText, toolRowId } from '@shared/turn-activity'
import { defaultModelSettingKey } from '@shared/session-defaults'
import { followSuggestionView } from '@shared/follow-suggestions'
import type { AgentStatus, ChatMessage } from '@shared/types'
import { setSignedOut } from '../../stores/signed-out-store'
import { useAgentStore } from '../../stores/agent-store'
import { useLayoutStore } from '../../stores/layout-store'
import { useSpendBlockStore } from '../../stores/spend-block-store'
import { bufferContent, createStreamingBuffer, drainTurn } from '../../services/streaming-buffer'
import type { ContentCoalescer } from '../../services/content-coalescer'
import { acceptedDesktopUserMessage } from '../../services/desktop-turn-submission'
import { emitSessionActivity, emitSessionRename, emitUserTurnAccepted } from '../../services/session-events'
import { notifyPeerLinkSpent, notifyTurnCompleted } from '../../services/notifications'
import { createRendererLogger } from '../../logger'
import { peerMessageToChatMessage } from './send-to-command'
import { formatUndeliveredMarker } from '@shared/peer-links'
import { clearProviderRetry, upsertProviderRetry } from './provider-retry'
import { expireRequestCard } from './expired-request'
import { isSecretCardId } from '@shared/agent-secret-request'
import { isAgentApprovalCardId } from '@shared/agent-approval-cards'
import { COMPACTING_STATUS_ID_PREFIX, COMPACTION_MARKER_PREFIX } from '@shared/system-markers'
import { isReasoningNoticeId } from '@shared/reasoning'
import { formatUsageLimitMarker } from '@shared/usage-limit-row'

const log = createRendererLogger('chat:panel')

/**
 * Window-wide, not per panel: exactly one mounted panel claims each event, so
 * with streaming off the whole reply died with the claiming panel when this was
 * per-instance.
 */
const streamingBuffer = createStreamingBuffer()

/**
 * Update a streamed assistant message if it exists, else append a fresh bubble.
 * Shared by the streaming-ON coalescer commit and the streaming-OFF release
 * so the two paths cannot drift.
 */
export function upsertAssistantContent(threadId: string, messageId: string, chunk: ContentChunk): void {
  const store = useAgentStore.getState()
  const session = store.sessions.find((s) => s.id === threadId)
  const messages = session?.messages
  let existing: ChatMessage | undefined
  if (messages) {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].id === messageId) {
        existing = messages[i]
        break
      }
    }
  }
  const text = applyContentText(existing?.content, chunk)
  if (existing) {
    store.updateMessage(threadId, messageId, { content: text })
  } else {
    store.appendMessage(threadId, {
      id: messageId,
      role: 'assistant',
      content: text,
      timestamp: Date.now(),
    })
  }
}

function sessionMessages(threadId: string): ChatMessage[] | undefined {
  return useAgentStore.getState().sessions.find((s) => s.id === threadId)?.messages
}

/** Newest first: a streaming message is near the end, so this rarely walks far. */
function hasMessage(threadId: string, messageId: string): boolean {
  const messages = sessionMessages(threadId) ?? []
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].id === messageId) return true
  return false
}

/**
 * Thinking ends when the agent does anything else: stamp how long it took on
 * each open thinking row of the current turn.
 */
function closeOpenReasoning(threadId: string, now: number): void {
  const messages = sessionMessages(threadId) ?? []
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role === 'user') break
    if (message.reasoning && message.reasoning.durationMs === undefined) {
      useAgentStore.getState().updateMessage(threadId, message.id, {
        reasoning: { ...message.reasoning, durationMs: Math.max(0, now - message.timestamp) },
      })
    }
  }
}

/** The cheap check for every reply token: only the newest row can still be thinking. */
function closeReasoningBeforeReply(threadId: string, now: number): void {
  const last = sessionMessages(threadId)?.at(-1)
  if (last?.reasoning && last.reasoning.durationMs === undefined) closeOpenReasoning(threadId, now)
}

/** With streaming off, a held message is whole once the agent does one of these. */
const ENDS_HELD_MESSAGE: ReadonlySet<RuntimeEvent['type']> = new Set([
  'user.message',
  'tool.started',
  'tool.denied',
  'request.opened',
  'turn.completed',
])

function releaseHeldMessages(threadId: string): void {
  for (const { messageId, text } of drainTurn(streamingBuffer, threadId)) {
    // The buffer already folded every chunk, so this is the whole body.
    upsertAssistantContent(threadId, messageId, { text })
  }
}

export interface ProviderEventContext {
  /** When false, a message is held in the window-wide buffer until it is whole: see `releaseHeldMessages`. */
  streamingEnabled: boolean
  coalescer: ContentCoalescer | null
}

/** Desktop's reducer from one provider event to agent-store (and side-effect) updates. */
export function reduceProviderEvent(event: RuntimeEvent, ctx: ProviderEventContext): void {
  const tid = event.threadId
  const { appendMessage, updateMessage, updateStatus, setTitle } = useAgentStore.getState()
  if (ENDS_HELD_MESSAGE.has(event.type) || (event.type === 'context_window' && event.replyEnded))
    releaseHeldMessages(tid)
  switch (event.type) {
    // This canonical event is the only point where Desktop presents the
    // user turn as sent. Mobile outboxes may already have a pending bubble;
    // the shared origin id collapses their accepted echo onto it.
    case 'user.message': {
      useAgentStore.getState().setPromptSuggestion(tid, null)
      if (event.handoffMarker) {
        appendMessage(tid, {
          id: event.handoffMarker.id,
          role: 'system',
          content: event.handoffMarker.text,
          timestamp: event.at - 1,
        })
      }
      const acceptedMessage = acceptedDesktopUserMessage(event)
      if (acceptedMessage) {
        const existing = useAgentStore
          .getState()
          .sessions.find((session) => session.id === tid)
          ?.messages.some((message) => message.id === acceptedMessage.id)
        if (existing) {
          updateMessage(tid, acceptedMessage.id, {
            ...acceptedMessage,
            deliveryState: undefined,
          })
        } else {
          appendMessage(tid, acceptedMessage)
        }
      }
      emitSessionActivity(tid, event.at)
      if (event.conversationTitle) {
        setTitle(tid, event.conversationTitle)
        emitSessionRename(tid, event.conversationTitle)
      }
      if (event.origin) emitUserTurnAccepted(tid, event.origin)
      break
    }
    case 'content': {
      // A compaction's status row is a quiet system row, updated in place, not an agent bubble.
      if (event.messageId.startsWith(COMPACTING_STATUS_ID_PREFIX)) {
        const content = `${COMPACTION_MARKER_PREFIX} ${event.text}`
        const exists = useAgentStore
          .getState()
          .sessions.find((s) => s.id === tid)
          ?.messages.some((m) => m.id === event.messageId)
        if (exists) updateMessage(tid, event.messageId, { content })
        else appendMessage(tid, { id: event.messageId, role: 'system', content, timestamp: Date.now() })
        break
      }
      // A subagent's text is a whole message that renders inside its agent's
      // row, so it skips the streaming buffer.
      if (event.parentToolCallId) {
        const exists = useAgentStore
          .getState()
          .sessions.find((s) => s.id === tid)
          ?.messages.some((m) => m.id === event.messageId)
        if (exists) updateMessage(tid, event.messageId, { content: event.text })
        else
          appendMessage(tid, {
            id: event.messageId,
            role: 'assistant',
            content: event.text,
            parentToolCallId: event.parentToolCallId,
            timestamp: Date.now(),
          })
        break
      }
      const chunk = { text: event.text, append: event.append }
      // Thinking is its own row, shown live whatever the streaming setting:
      // the row is made here (after committing pending text, so the order
      // holds) and the text then streams like a reply's.
      if (event.streamKind === 'reasoning' && !isReasoningNoticeId(event.messageId)) {
        if (!hasMessage(tid, event.messageId)) {
          ctx.coalescer?.flushThread(tid)
          releaseHeldMessages(tid)
          const now = Date.now()
          closeOpenReasoning(tid, now)
          appendMessage(tid, { id: event.messageId, role: 'assistant', content: '', reasoning: {}, timestamp: now })
        }
        if (ctx.coalescer) ctx.coalescer.push(tid, event.messageId, chunk)
        else upsertAssistantContent(tid, event.messageId, chunk)
        break
      }
      closeReasoningBeforeReply(tid, Date.now())
      if (!ctx.streamingEnabled) {
        // More text for a message already shown extends it in place.
        if (hasMessage(tid, event.messageId)) {
          upsertAssistantContent(tid, event.messageId, chunk)
          break
        }
        if (!streamingBuffer.get(tid)?.has(event.messageId)) releaseHeldMessages(tid)
        bufferContent(streamingBuffer, tid, event.messageId, chunk)
        break
      }
      ctx.coalescer?.push(tid, event.messageId, chunk)
      break
    }
    case 'peer.message': {
      // Both sides render live. The backend persisted the same ids, so
      // appendMessage's id-idempotency collapses the stored row onto this
      // bubble instead of showing the delivery twice after a reload.
      const ownLabel = useAgentStore.getState().sessions.find((s) => s.id === tid)?.title ?? tid
      appendMessage(tid, peerMessageToChatMessage(event, ownLabel))
      break
    }
    case 'peer.undelivered': {
      // Same id as the row the backend stored, so a reload or a replay lands on it.
      const content = formatUndeliveredMarker({
        to: event.peerThreadId,
        toLabel: event.peerLabel,
        reason: event.reason,
        text: event.text,
        sent: event.sent,
        ...(event.held ? { held: true } : {}),
      })
      const exists = useAgentStore
        .getState()
        .sessions.find((s) => s.id === tid)
        ?.messages.some((m) => m.id === event.messageId)
      if (exists) updateMessage(tid, event.messageId, { content })
      else appendMessage(tid, { id: event.messageId, role: 'system', content, timestamp: event.at })
      if (event.notify) {
        void notifyPeerLinkSpent({
          fromLabel: event.fromLabel,
          toLabel: event.peerLabel,
          threadId: tid,
          displayedSessionIds: useLayoutStore.getState().displayedChatSessionIds(),
          onClick: () => useLayoutStore.getState().selectChatSession(tid),
        })
      }
      break
    }
    case 'approval.result': {
      // Same id and content as the row the backend stored, so a reload lands on it.
      const exists = useAgentStore
        .getState()
        .sessions.find((s) => s.id === tid)
        ?.messages.some((m) => m.id === event.messageId)
      if (!exists)
        appendMessage(tid, { id: event.messageId, role: 'system', content: event.content, timestamp: event.at })
      // The result row is the card's one line from now on (a secret's saved, declined or expired line too),
      // as a reload shows it: the answered card does not stay above it.
      if (isSecretCardId(event.requestId) || isAgentApprovalCardId(event.requestId))
        useAgentStore.getState().removeMessage(tid, `approval_${event.requestId}`)
      break
    }
    case 'limit-resume.changed': {
      // The sidebar lists a chat that waits for its reset apart from Needs you.
      useAgentStore.getState().noteLimitState(tid, event.state)
      // The stored resume row, same id and content, so a reload lands on it.
      const row = event.row
      if (!row) break
      const exists = useAgentStore
        .getState()
        .sessions.find((s) => s.id === tid)
        ?.messages.some((m) => m.id === row.messageId)
      if (!exists) appendMessage(tid, { id: row.messageId, role: 'system', content: row.content, timestamp: row.at })
      break
    }
    case 'merge-back.row': {
      // A fork's summary card: same id and content as the stored row; null once discarded.
      // Delivered, it moves to just above the message that carried it, as a reload shows it.
      const messages = useAgentStore.getState().sessions.find((s) => s.id === tid)?.messages
      if (!messages) break
      const rest = messages.filter((m) => m.id !== event.messageId)
      if (event.content === null) {
        if (rest.length !== messages.length) useAgentStore.getState().replaceRows(tid, rest)
        break
      }
      const row = { id: event.messageId, role: 'system' as const, content: event.content, timestamp: event.at }
      const at = rest.findIndex((m) => m.timestamp > event.at)
      useAgentStore
        .getState()
        .replaceRows(tid, at === -1 ? [...rest, row] : [...rest.slice(0, at), row, ...rest.slice(at)])
      break
    }
    case 'task.notification': {
      // The transcript's copy is a user line, so this is one too: MessageBubble
      // splits both into the same row, and a reload replaces this one. A replay
      // after that reload must not add it back beside the transcript row.
      const transcriptRows = (useAgentStore.getState().sessions.find((s) => s.id === tid)?.messages ?? [])
        .filter((m) => m.role === 'user' && !m.id.startsWith('task_'))
        .flatMap((m) => (splitSyntheticUserText(m.content)?.parts ?? []).map((part) => ({ part, at: m.timestamp })))
      if (transcriptShowsTaskNotification(transcriptRows, event)) break
      appendMessage(tid, {
        id: event.messageId,
        role: 'user',
        content: taskNotificationText(event),
        timestamp: event.at,
      })
      break
    }
    case 'tool.started': {
      closeOpenReasoning(tid, Date.now())
      const existing = useAgentStore
        .getState()
        .sessions.find((s) => s.id === tid)
        ?.messages.find((m) => m.toolCalls?.some((tc) => tc.id === event.toolId))
      if (existing) {
        updateMessage(tid, existing.id, {
          toolCalls: existing.toolCalls?.map((tc) =>
            tc.id === event.toolId
              ? {
                  ...tc,
                  name: event.toolName,
                  input: toolInputText(event.input),
                  startedAt: tc.startedAt ?? Date.now(),
                  status: tc.status ?? 'running',
                }
              : tc,
          ),
        })
        break
      }
      appendMessage(tid, {
        id: toolRowId(tid, event.toolId),
        role: 'assistant',
        content: '',
        toolCalls: [
          {
            id: event.toolId,
            name: event.toolName,
            input: toolInputText(event.input),
            status: 'running',
            startedAt: Date.now(),
            ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
          },
        ],
        timestamp: Date.now(),
      })
      break
    }
    case 'tool.completed': {
      const sessions = useAgentStore.getState().sessions
      const session = sessions.find((s) => s.id === tid)
      const toolMsg = session?.messages.find((m) => m.toolCalls?.some((tc) => tc.id === event.toolId))
      if (toolMsg) {
        updateMessage(tid, toolMsg.id, {
          toolCalls: toolMsg.toolCalls?.map((tc) =>
            tc.id === event.toolId
              ? {
                  ...tc,
                  output: event.output,
                  status: event.isError ? ('error' as const) : ('completed' as const),
                  ...(tc.startedAt !== undefined ? { durationMs: Math.max(0, Date.now() - tc.startedAt) } : {}),
                  ...(event.isError ? { isError: true as const } : {}),
                }
              : tc,
          ),
        })
      }
      break
    }
    case 'tool.denied': {
      // Policy-level denial (e.g. Plan mode blocked a Write). Render as
      // a denial pill in the chat stream so the user sees the block.
      appendMessage(tid, {
        id: `denied_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        role: 'system',
        content: '',
        timestamp: Date.now(),
        denial: {
          toolName: event.toolName,
          reason: event.reason,
          mode: event.mode,
        },
      })
      break
    }
    case 'request.opened': {
      closeOpenReasoning(tid, Date.now())
      appendMessage(tid, {
        id: `approval_${event.requestId}`,
        role: 'assistant',
        content: '',
        approval: {
          toolName: event.toolName,
          detail: event.detail,
          status: 'pending',
          ...(event.reason ? { reason: event.reason } : {}),
          ...(event.hostWrite ? { hostWrite: event.hostWrite } : {}),
          ...(event.permissions ? { permissions: event.permissions } : {}),
          ...(event.hubBatch ? { hubBatch: event.hubBatch } : {}),
          ...(event.hubSettle ? { hubSettle: event.hubSettle } : {}),
          ...(event.secretRequest ? { secretRequest: event.secretRequest } : {}),
          ...(event.deviceAccess ? { deviceAccess: event.deviceAccess } : {}),
        },
        timestamp: Date.now(),
      })
      break
    }
    case 'request.closed': {
      const sessions = useAgentStore.getState().sessions
      const session = sessions.find((s) => s.id === tid)
      const approvalMsg = session?.messages.find((m) => m.id === `approval_${event.requestId}`)
      if (approvalMsg?.approval) {
        updateMessage(tid, approvalMsg.id, {
          approval: {
            ...approvalMsg.approval,
            status: event.decision === 'approve' ? 'accepted' : 'rejected',
          },
        })
      }
      break
    }
    case 'request.expired':
      expireRequestCard(tid, event.requestId, event.reason)
      break
    case 'turn.completed': {
      clearProviderRetry(tid)
      closeOpenReasoning(tid, Date.now())
      // Claude and Codex report the session's cumulative cost here, as OpenCode does on context_window.
      if (typeof event.costUsd === 'number') useAgentStore.getState().setCostUsd(tid, event.costUsd)
      // Shown next to the cost; an older backend sends neither.
      if (typeof event.inputTokens === 'number' && typeof event.outputTokens === 'number')
        useAgentStore
          .getState()
          .setLastTurnTokens(tid, { inputTokens: event.inputTokens, outputTokens: event.outputTokens })
      // Token usage comes from context_window events only: a remote backend
      // from before 2026-12-25 sends usedTokens here without cached tokens.
      // Stamp wall-clock duration on the last assistant message so the
      // bubble can render "Worked for X.Xs".
      if (event.durationMs !== undefined) {
        const store = useAgentStore.getState()
        const sessForDur = store.sessions.find((s) => s.id === tid)
        if (sessForDur) {
          for (let i = sessForDur.messages.length - 1; i >= 0; i--) {
            if (sessForDur.messages[i].role === 'assistant') {
              store.updateMessage(tid, sessForDur.messages[i].id, {
                turnDurationMs: event.durationMs,
              })
              break
            }
          }
        }
      }
      // Native OS notification if user isn't looking at this chat.
      const store = useAgentStore.getState()
      const sess = store.sessions.find((s) => s.id === tid)
      if (sess) {
        const projectName = sess.projectPath?.split('/').pop()
        const agentLabel = agentLabelFor(sess.type)
        void notifyTurnCompleted({
          sessionTitle: sess.title ?? 'New conversation',
          projectName,
          agentLabel,
          threadId: tid,
          displayedSessionIds: useLayoutStore.getState().displayedChatSessionIds(),
          onClick: () => useLayoutStore.getState().selectChatSession(tid),
        })
      }
      break
    }
    case 'turn.retrying': {
      upsertProviderRetry(tid, event.message)
      break
    }
    case 'context_window': {
      // Real context usage from SDK - reflects compaction too
      useAgentStore.getState().setTokenUsage(tid, {
        usedTokens: event.usedTokens,
        maxTokens: event.maxTokens ?? null,
      })
      // ACP adapters (currently OpenCode) also forward cumulative cost
      // here. Push it onto the session for the composer footer.
      if (typeof event.costUsd === 'number') {
        useAgentStore.getState().setCostUsd(tid, event.costUsd)
      }
      // Lets the picker name the model instead of showing "Default".
      if (event.model) {
        useAgentStore.getState().setResolvedModel(tid, event.model)
      }
      break
    }
    case 'session.provider': {
      useAgentStore.getState().setInstanceId(tid, event.instanceId ?? undefined)
      // A mode set from another client (a phone) or carried by its turn.
      if (event.runtimeMode) useAgentStore.getState().setRuntimeMode(tid, event.runtimeMode)
      if (typeof event.canSteer === 'boolean') useAgentStore.getState().setCanSteer(tid, event.canSteer)
      break
    }
    case 'spend.blocked': {
      // ChatInput warns on this pair before the next send.
      if (event.model) {
        useSpendBlockStore.getState().record({
          instanceId: event.instanceId,
          model: event.model,
          reason: event.reason,
          scope: event.scope,
          resetsAtMs: event.resetsAtMs,
        })
      }
      break
    }
    case 'model.unavailable': {
      // The adapter already switched to the default; clear the stored pick
      // so reopening the chat does not bring the retired model back. A
      // newer pick made before this event arrived is left alone.
      const current = useAgentStore.getState().sessions.find((s) => s.id === tid)
      if (current?.model === event.model) {
        useAgentStore.getState().setModel(tid, '')
        window.api.app
          .setConversationModel?.(tid, '')
          .catch((err: unknown) => log.warn('clear retired model failed', err))
      }
      // And the machine default, or every new chat would start on it again.
      if (current) {
        const key = defaultModelSettingKey(current.type)
        void window.api.settings
          ?.get?.(key)
          .then((stored: string | null) => {
            if (stored === event.model) return window.api.settings?.set?.(key, '')
          })
          .catch((err: unknown) => log.warn('clear retired default model failed', err))
      }
      appendMessage(tid, {
        id: `model_unavailable_${Date.now()}`,
        role: 'system',
        content: `${event.model} is not available on this account any more. This chat now uses the default model.`,
        timestamp: Date.now(),
      })
      break
    }
    case 'model.variants': {
      // Agent-reported variant set for the currently selected model
      // (OpenCode ACP). Drives the composer's effort control.
      useAgentStore.getState().setVariants(tid, event.availableVariants, event.currentVariant, event.modelId)
      break
    }
    case 'plan.proposed': {
      closeOpenReasoning(tid, Date.now())
      appendMessage(tid, {
        id: `plan_${event.planId}`,
        role: 'assistant',
        content: '',
        timestamp: Date.now(),
        plan: { id: event.planId, markdown: event.planMarkdown },
      })
      break
    }
    case 'todo.updated': {
      // Replaced in place, not appended: Codex re-sends the whole list on
      // every step change, so appending would stack a card per update.
      const todoMsgId = `todo_${event.todoId}`
      const store = useAgentStore.getState()
      const has = store.sessions.find((s) => s.id === tid)?.messages.some((m) => m.id === todoMsgId)
      if (has) {
        updateMessage(tid, todoMsgId, { todos: { id: event.todoId, items: event.items } })
      } else {
        appendMessage(tid, {
          id: todoMsgId,
          role: 'assistant',
          content: '',
          timestamp: Date.now(),
          todos: { id: event.todoId, items: event.items },
        })
      }
      break
    }
    case 'question.asked': {
      closeOpenReasoning(tid, Date.now())
      appendMessage(tid, {
        id: `question_${event.requestId}`,
        role: 'assistant',
        content: '',
        timestamp: Date.now(),
        question: {
          requestId: event.requestId,
          questions: event.questions,
          status: 'pending',
        },
      })
      break
    }
    case 'question.answered': {
      const sessions = useAgentStore.getState().sessions
      const session = sessions.find((s) => s.id === tid)
      const qMsg = session?.messages.find((m) => m.id === `question_${event.requestId}`)
      if (qMsg?.question) {
        updateMessage(tid, qMsg.id, {
          question: { ...qMsg.question, status: 'answered', answers: event.answers },
        })
      }
      break
    }
    case 'file.edited': {
      // One diff card per file changed during the turn (git-checkpoint
      // derived). Coalesce re-edits of the same file within a turn by id.
      const id = fileDiffRowId(event.fileEditId)
      const sessions = useAgentStore.getState().sessions
      const session = sessions.find((s) => s.id === tid)
      const existing = session?.messages.find((m) => m.id === id)
      const fileDiff = {
        fileEditId: event.fileEditId,
        repoRoot: event.repoRoot,
        relPath: event.relPath,
        changeKind: event.changeKind,
        oldContent: event.oldContent,
        newContent: event.newContent,
        status: 'pending' as const,
        ...(event.noRevert ? { noRevert: event.noRevert } : {}),
        ...(event.diffOmitted ? { diffOmitted: event.diffOmitted } : {}),
      }
      if (existing) {
        updateMessage(tid, id, { fileDiff })
      } else {
        appendMessage(tid, { id, role: 'assistant', content: '', timestamp: Date.now(), fileDiff })
      }
      break
    }
    case 'session.execution-root-changed': {
      // The backend COMMITTED a move: the provider is already running
      // there. Unlike `worktree.drift` this is not a suggestion, and unlike
      // the old pointer write it is revision-guarded, so a late event from
      // a client that was asleep cannot drag the chip backwards.
      useAgentStore.getState().applyExecutionRoot(tid, {
        path: event.to.path,
        branch: event.to.branch,
        revision: event.revision,
        isWorktree: event.to.isWorktree,
      })
      break
    }
    case 'worktree.drift': {
      // Suggestion only - swapping the pointer is the user's call (three
      // agents in three worktrees would ping-pong an auto-swap).
      // Already-followed worktrees are skipped (per-turn re-arm would
      // otherwise re-suggest where you are).
      //
      // Remote sessions used to be dropped here, because following meant
      // writing a remote absolute path into local routing. Relocation is
      // now a request to the backend that OWNS the path: this renderer
      // holds the suggestion, hands it straight back to the same machine,
      // and never interprets it. So remote drift is followable now.
      const drifted = useAgentStore.getState().sessions.find((s) => s.id === tid)
      if (drifted?.worktreePath === event.worktreePath) break
      // Muted with "Not in this chat", or the "off" notice closed, maybe on
      // another client: say nothing, and take down what this window still shows.
      const follow = event.followSuggestions ?? 'auto'
      const dismissedHere = drifted?.followNoticeDismissed ?? false
      const view = followSuggestionView(
        follow,
        event.workedWorktrees ?? 0,
        (event.followNoticeDismissed ?? false) || dismissedHere,
      )
      if (view.kind === 'chip' && dismissedHere) useAgentStore.getState().setFollowNoticeDismissed(tid, false)
      if (follow === 'muted' || view.kind === 'hidden') {
        useAgentStore.getState().setDriftSuggestion(tid, null)
        break
      }
      useAgentStore.getState().setDriftSuggestion(tid, {
        worktreePath: event.worktreePath,
        branch: event.branch,
        followSuggestions: follow,
        workedWorktrees: event.workedWorktrees ?? 0,
      })
      break
    }
    case 'error': {
      if (event.signedOut) setSignedOut(tid, true)
      clearProviderRetry(tid)
      closeOpenReasoning(tid, Date.now())
      const errMsg: ChatMessage = {
        id: `error_${Date.now()}`,
        role: 'system',
        // The same text the registry stores, so a reload shows the same row.
        content: event.usageLimitRow
          ? formatUsageLimitMarker({ ...event.usageLimitRow, message: event.message })
          : `Error: ${event.message}`,
        timestamp: Date.now(),
      }
      appendMessage(tid, errMsg)
      // Persisted by the registry, not here: this listener only exists when
      // a desktop window is attached, so a phone talking to a headless
      // server lost the card on reload.
      break
    }
    case 'status': {
      updateStatus(tid, event.status as AgentStatus)
      if (event.status !== 'running') clearProviderRetry(tid)
      else {
        setSignedOut(tid, false)
        // A new turn makes the last suggestion stale.
        useAgentStore.getState().setPromptSuggestion(tid, null)
      }
      break
    }
    case 'prompt.suggestion': {
      // A queued message may already have started the next turn.
      const status = useAgentStore.getState().sessions.find((s) => s.id === tid)?.status
      if (status !== 'running' && status !== 'thinking') useAgentStore.getState().setPromptSuggestion(tid, event.text)
      break
    }
  }
}
