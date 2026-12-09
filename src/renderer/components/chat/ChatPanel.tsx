import { cn } from '../../lib/utils'
import { useChatWaitStore } from '../../stores/chat-wait-store'
import { isProjectCloning, waitForProjectClone } from '../../services/project-clone'
import { cancelHeldSends, holdSend, sendMustWait, settleHeldSends, useHeldSends } from '../../services/held-sends'
import { queuedTurnComposerText } from '@shared/queued-turns'
import { QueuedTurnBar } from './QueuedTurnBar'
import { ComposerWorkingIndicator } from './ComposerWorkingIndicator'
import { useChatStatusBand } from './ChatStatusBand'
import { LoadingStatus } from '../ui/loading-status'
import { ChatSkeleton } from '../ui/chat-skeleton'
import { perfSpan } from '../../perf'
import { useState, useCallback, useRef, useEffect, useMemo, type ReactNode } from 'react'
import type { HostWriteResponse } from '@shared/agent-host-writes'
import type { ReasoningEffort } from '@shared/models'
import { useAgentStore, adoptStartedRuntimeMode, runtimeModeToSend, type RuntimeMode } from '../../stores/agent-store'
import { ensureFullHistory } from '../../services/history-loader'
import { useDraftStore } from '../../stores/draft-store'
import { useTerminalStore } from '../../stores/terminal-store'
import { useKanbanStore } from '../../stores/kanban-store'
import { useProviderInstanceStore } from '../../stores/provider-instance-store'
import { useMachineStore } from '../../stores/machine-store'
import { ROTATION_MARKER_PREFIX, AGENT_SWITCH_MARKER_PREFIX } from '@shared/rotation-marker'
import { QueuedSwitchHint, SwitchHint } from './SwitchHint'
import { useQueuedSwitchStore } from '../../stores/queued-switch-store'
import { isHandoffSource, nextPendingHandoffFrom, planTurnHandoff } from '@shared/handoff'
import { parseSendTo, resolveSendToTarget } from './send-to-command'
import { parseLinkCommand, resolveLinkTarget } from './link-command'
import { reduceProviderEvent, upsertAssistantContent } from './provider-event-reducer'
import { MessageList } from './MessageList'
import { applyProviderSelection, changeModel, changeReasoningEffort, changeRuntimeMode } from './chat-session-settings'
import { useChatSearch } from './useChatSearch'
import { SlashHelpOverlay } from './SlashHelpOverlay'
import { ChatInput, type ChatSendResult } from './ChatInput'
import { chatIdentity } from './chat-identity'
import { RemoteAuthBanner, invalidateRemoteAuthCache } from './RemoteAuthBanner'
import { ForkLineageBanner } from './ForkLineageBanner'
import { MergeBackDialog } from './MergeBackDialog'
import { PeerLinkBanner } from './PeerLinkBanner'
import { CompactionOfferBanner } from './CompactionOfferBanner'
import { shouldOfferCompaction } from '@shared/compaction-offer'
import { isDraftSessionId } from '@shared/new-chat-draft'
import { runningPlaceholder } from '@shared/turn-delivery'
import { AGENT_APPROVAL_ID_PREFIX } from '@shared/agent-approval-cards'
import { materializeDraft, takeFirstSend } from '../../services/draft-chat'
import { ContextWindowMeter } from './ContextWindowMeter'
import { onSessionRename, emitSessionRename, onReducedProviderEvent } from '../../services/session-events'
import { isAssistantStreamingEnabled } from '../../services/streaming-pref'
import { createRendererLogger } from '../../logger'

const log = createRendererLogger('chat:panel')
import { createContentCoalescer, type ContentCoalescer } from '../../services/content-coalescer'
import {
  finishRuntimeEventLifecycle,
  messageLifecycle,
  prepareRuntimeEventLifecycle,
} from '../../services/message-lifecycle'
import { LinkedPrControl } from '../reviews/LinkedPrControl'
import { ChatDetailsPopover } from './ChatDetailsPopover'
import { expireIfRefused } from './expired-request'
import {
  interruptFoundNoTurn,
  validateUserMessageImages,
  type UserMessagePillsMeta,
  type UserTurnSubmissionV1,
} from '@shared/provider-events'
import {
  desktopComposerFingerprint,
  desktopPreparedTurns,
  desktopRecoveryResolutionAllowsSend,
  desktopTurnAttempts,
  pendingDesktopUserMessage,
  shouldRetainPreparedDesktopTurn,
  submitProgrammaticTurn,
  submitDesktopUserTurn,
  type DesktopTurnSubmissionDependencies,
} from '../../services/desktop-turn-submission'
import { fitImageToBudget } from '../../services/image-downscale'
import { imageRefusalMessage, MESSAGE_IMAGE_WIRE_BUDGET } from '@shared/image-resize'
import { InPaneSearchBar } from '../InPaneSearchBar'
import { defaultInstanceId, agentLabel, type AgentProvider, type AgentType, type ChatMessage } from '@shared/types'
import { defaultInstanceSettingKey } from '@shared/session-defaults'
import { useLayoutStore } from '../../stores/layout-store'
import { useFollowUpDefault } from '../../services/effective-settings'
import type { ChatSlot } from '../../services/chat-workspace'
import { focusComposer } from '../../services/composer-registry'
import {
  cloneDraftPayload,
  requiresDraftTransferConfirmation,
  withDraftProvenance,
} from '../../services/draft-transfer'
import { providerKindFor } from '@shared/types'
import { speaksAcp } from '@shared/acp-agents'
import { confirm } from '../ui/confirm'
import { Toolbar, ToolbarItem, ToolbarOverflow, useContainerTier } from '../ui/toolbar'
import { overflowedItems, toolbarTier } from '../ui/toolbar-steps'
import { isSyntheticOnlyMessage } from './SyntheticUserRow'
import { fileDiffNoRevertMessage } from '@shared/file-diff-revert'
import { useHubView } from '../../stores/hub-store'
import { HubChip, hubOverflowEntry } from '../hub/HubChip'
import { ChildBanner } from '../hub/ChildBanner'
import { showArchiveRefusal } from '../hub/hub-actions'

interface ChatPanelProps {
  /**
   * Override the session this panel renders. Legacy unslotted callers fall
   * back to the primary mirror; an explicit slot with no binding stays empty.
   */
  sessionIdOverride?: string | null
  chatSlot?: ChatSlot
  visible?: boolean
  showFocusIndicator?: boolean
  /** Optional close button for the right-hand panel in dual mode. */
  onClose?: () => void
  onOpenBeside?: () => void
  /**
   * The landing screen (`ChatLanding`), in place of the header and the
   * transcript: `intro` above the composer, `composerLead` first in its
   * footer bar, `after` below it and `footer` pinned to the bottom.
   */
  landing?: {
    intro: ReactNode
    composerLead?: ReactNode
    after?: ReactNode
    footer?: ReactNode
  }
  /** Composer placeholder while there is no session. */
  emptyPlaceholder?: string
}

function slotSessions(
  state: { primarySessionId: string | null; secondarySessionId: string | null },
  chatSlot: ChatSlot | undefined,
): { own: string | null; other: string | null } {
  if (chatSlot === 'primary') return { own: state.primarySessionId, other: state.secondarySessionId }
  if (chatSlot === 'secondary') return { own: state.secondarySessionId, other: state.primarySessionId }
  return { own: null, other: null }
}

export function ChatPanel({
  sessionIdOverride,
  chatSlot,
  visible = true,
  showFocusIndicator = false,
  onClose,
  onOpenBeside,
  landing,
  emptyPlaceholder,
}: ChatPanelProps = {}) {
  const [agentType, setAgentType] = useState<AgentType>('claude-code')
  const [editingTitle, setEditingTitle] = useState(false)
  const [editTitleValue, setEditTitleValue] = useState('')
  const titleInputRef = useRef<HTMLInputElement>(null)

  const slotSessionId = useLayoutStore((state) => slotSessions(state, chatSlot).own)
  const focusedChatSlot = useLayoutStore((state) => state.focusedChatSlot)
  const focusChatSlot = useLayoutStore((state) => state.focusChatSlot)
  const opening = useChatWaitStore((s) => (chatSlot && !landing ? s.opening[chatSlot] : undefined))
  const activeSession = useAgentStore((s) => {
    // The landing screen names its draft itself, and null there means none:
    // the draft in the slot may be for a project no longer listed.
    const resolvedId =
      opening?.id ??
      (landing ? sessionIdOverride : (sessionIdOverride ?? (chatSlot ? slotSessionId : s.activeSessionId)))
    return s.sessions.find((sess) => sess.id === resolvedId)
  })
  // Per-action selectors (stable identities) instead of a bare useAgentStore(),
  // which subscribed ChatPanel to the whole store and re-rendered it on every
  // token of *other* sessions (e.g. the other dual-chat panel).
  const appendMessage = useAgentStore((s) => s.appendMessage)
  const updateMessage = useAgentStore((s) => s.updateMessage)
  const updateStatus = useAgentStore((s) => s.updateStatus)
  const setTitle = useAgentStore((s) => s.setTitle)
  const storeSetRuntimeMode = useAgentStore((s) => s.setRuntimeMode)
  const storeSetInstanceId = useAgentStore((s) => s.setInstanceId)
  const clearMessages = useAgentStore((s) => s.clearMessages)
  const removeSession = useAgentStore((s) => s.removeSession)
  const providerStartedRef = useRef<Set<string>>(new Set())
  const pendingNoteRef = useRef<{ sessionId: string; text: string } | null>(null)
  const agentStartedRef = useRef<Set<string>>(new Set())
  const [slashHelpOpen, setSlashHelpOpen] = useState(false)
  // The fork the merge-back dialog was opened for; a session change closes it.
  const [mergeBackFor, setMergeBackFor] = useState<string | null>(null)

  const messages = opening ? [] : (activeSession?.messages ?? [])
  const status = activeSession?.status ?? 'idle'

  // Compaction nudge. A one-minute tick is what lets the banner appear on a
  // pane the user left alone for over an hour, since nothing else re-renders it.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(id)
  }, [])
  const [compactionDismissedFor, setCompactionDismissedFor] = useState<string | null>(null)
  const offerCompaction =
    activeSession?.id !== compactionDismissedFor &&
    shouldOfferCompaction({
      provider: activeSession?.type,
      usedTokens: activeSession?.tokenUsage?.usedTokens,
      lastMessageAt: messages.length ? messages[messages.length - 1].timestamp : undefined,
      busy: status === 'running' || status === 'thinking',
      now,
    })
  const pendingDeliveryState = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index]
      // A task notice landing mid-send is not the send.
      if (message.role === 'user' && !isSyntheticOnlyMessage(message)) return message.deliveryState
    }
    return undefined
  }, [messages])
  // A send denies an approval the turn waits on (the backend does it). The
  // agent's own cards (host writes, child batches, peer sends) do not hold the
  // turn and are left open.
  const approvalHoldsTurn = useMemo(
    () =>
      messages.some(
        (m) =>
          m.approval?.status === 'pending' &&
          !m.approval.hostWrite &&
          !m.approval.hubBatch &&
          !m.approval.secretRequest &&
          !m.id.startsWith(`approval_${AGENT_APPROVAL_ID_PREFIX}`),
      ),
    [messages],
  )
  const hasSession = activeSession !== undefined || opening !== undefined
  const sessionId = opening?.id ?? activeSession?.id ?? null
  useEffect(() => {
    setMergeBackFor(null)
  }, [sessionId])
  const wait = useChatWaitStore((s) => (sessionId ? s.waits[sessionId] : undefined))
  const followUpDefault = useFollowUpDefault(sessionId)
  const projectPath = opening?.projectPath ?? activeSession?.projectPath
  const resumeSessionId = activeSession?.resumeSessionId
  const chatTitle = opening?.title ?? activeSession?.title ?? 'New conversation'
  const hub = useHubView(activeSession?.draft ? null : sessionId)
  const statusBand = useChatStatusBand({
    sessionId,
    primary: chatSlot === 'primary',
    title: activeSession?.title ?? 'Untitled chat',
    machineId: activeSession?.machineId ?? 'local',
  })
  const otherSessionId = useLayoutStore((state) => slotSessions(state, chatSlot).other)
  const hasDraftPayload = useDraftStore((state) =>
    Boolean(
      sessionId &&
      (state.drafts[sessionId] || state.pillsBySession[sessionId]?.length || state.imagesBySession[sessionId]?.length),
    ),
  )
  const focusSlot = useCallback(() => {
    if (chatSlot) focusChatSlot(chatSlot)
  }, [chatSlot, focusChatSlot])
  const isVisiblyFocused = showFocusIndicator && chatSlot === focusedChatSlot
  const copyPromptToOtherChat = useCallback(async () => {
    if (!sessionId || !otherSessionId || !activeSession) return
    const draftStore = useDraftStore.getState()
    const source = {
      text: draftStore.drafts[sessionId] ?? '',
      pills: draftStore.pillsBySession[sessionId] ?? [],
      images: draftStore.imagesBySession[sessionId] ?? [],
    }
    if (!source.text && source.pills.length === 0 && source.images.length === 0) return
    const targetSession = useAgentStore.getState().sessions.find((candidate) => candidate.id === otherSessionId)
    if (!targetSession) return
    const targetHasDraft = Boolean(
      draftStore.drafts[otherSessionId] ||
      draftStore.pillsBySession[otherSessionId]?.length ||
      draftStore.imagesBySession[otherSessionId]?.length,
    )
    const crossesBoundary = requiresDraftTransferConfirmation(activeSession, targetSession)
    const [title, body] = [
      targetHasDraft ? 'Replace the other chat’s existing draft?' : '',
      crossesBoundary ? 'This copies prompt context across a machine or provider profile boundary.' : '',
    ].filter(Boolean)
    if (title && !(await confirm({ title, body, confirmLabel: 'Copy' }))) return
    // Either panel can switch chats while the dialog is open.
    const now = slotSessions(useLayoutStore.getState(), chatSlot)
    if ((sessionIdOverride ?? now.own) !== sessionId || now.other !== otherSessionId) return
    const clone = cloneDraftPayload(source, {
      nextId: () => crypto.randomUUID(),
      createPreviewUrl: (file) => URL.createObjectURL(file),
    })
    draftStore.replaceDraftPayload(otherSessionId, {
      ...clone,
      text: withDraftProvenance(clone.text, `${chatTitle} · ${agentLabel(activeSession.type)}`),
    })
    useLayoutStore.getState().selectChatSession(otherSessionId)
    setTimeout(() => focusComposer(otherSessionId), 0)
  }, [activeSession, chatSlot, chatTitle, otherSessionId, sessionId, sessionIdOverride])
  const remoteMachine = useMachineStore((state) => state.remotes.find((m) => m.id === activeSession?.machineId))
  const remoteMachineName = remoteMachine?.name
  const identity = useMemo(
    () =>
      chatIdentity({
        machineId: activeSession?.machineId,
        machineName: remoteMachineName,
        projectPath,
        title: chatTitle,
        parentTitle: hub.parent?.title,
        worktreeBranch: activeSession?.worktreeBranch,
      }),
    [
      activeSession?.machineId,
      activeSession?.worktreeBranch,
      chatTitle,
      hub.parent?.title,
      projectPath,
      remoteMachineName,
    ],
  )
  const runtimeMode = activeSession?.runtimeMode ?? 'sandbox'
  const model = activeSession?.model
  const resolvedModel = activeSession?.resolvedModel
  const reasoningEffort = activeSession?.reasoningEffort
  const instanceId = activeSession?.instanceId
  // Hidden until the first context_window event: the char estimate read "0" for every fresh chat.
  const contextUsage =
    hasSession && activeSession?.tokenUsage
      ? { usedTokens: activeSession.tokenUsage.usedTokens, maxTokens: activeSession.tokenUsage.maxTokens ?? 200000 }
      : undefined

  const handleRuntimeModeChange = useCallback(
    (mode: RuntimeMode) => {
      if (!sessionId) return
      changeRuntimeMode(sessionId, mode)
    },
    [sessionId],
  )

  const handleModelChange = useCallback(
    (m: string) => {
      if (!sessionId) return
      changeModel(sessionId, agentType, m)
      // `agentType` is read above, so it belongs here: without it the callback
      // keeps the agent it was created with and files the model under the wrong
      // one after a provider switch.
    },
    [sessionId, agentType],
  )

  const handleReasoningEffortChange = useCallback(
    (effort: ReasoningEffort) => {
      if (!sessionId) return
      changeReasoningEffort(sessionId, effort)
    },
    [sessionId],
  )

  useEffect(() => {
    if (activeSession?.type) {
      setAgentType(activeSession.type)
    }
  }, [activeSession?.type])

  /**
   * Wrap setAgentType so switching mid-chat tears down the old provider
   * session and clears the started refs. The next handleSend will call
   * provider.startSession with the newly-picked kind, giving the appearance
   * of continuing the same chat with a different agent. Without this, the
   * dropdown would stay disabled (canChangeAgent false) forever after the
   * first turn because the ref never clears.
   */
  const accountBeforeSwitchRef = useRef(new Map<string, string>())
  const handleAgentTypeChange = useCallback(
    async (t: AgentType): Promise<boolean> => {
      if (opening || (sessionId && useChatWaitStore.getState().waits[sessionId]?.pending)) return false
      const prevType = agentType
      setAgentType(t)
      if (!sessionId) return false
      // Undo of this switch goes back to this account, not the agent's default.
      if (instanceId) accountBeforeSwitchRef.current.set(`${sessionId}:${prevType}`, instanceId)
      useChatWaitStore.getState().begin(sessionId, `Switching to ${agentLabel(t)}...`)
      const switchSpan = perfSpan('provider.switch.action', { thread: sessionId, kind: 'agent', from: prevType, to: t })
      try {
        // Persist first so a failed write cannot leave the picker and DB on
        // different providers. The backend commits the switch marker and the
        // pending context handoff in the same transaction; an older one answers
        // without `pendingHandoffFrom` and the two are written below instead.
        const hasPriorMessages = (activeSession?.messages?.length ?? 0) > 0
        const markerId = `agentswap_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
        let restored: Awaited<ReturnType<typeof window.api.app.setConversationProviderSelection>>
        try {
          restored = await window.api.app.setConversationProviderSelection(sessionId, t, defaultInstanceId(t), {
            hasHistory: hasPriorMessages,
            markerId,
          })
        } catch (err) {
          setAgentType(prevType)
          log.warn('failed to persist provider selection', err)
          useChatWaitStore
            .getState()
            .fail(sessionId, `Could not switch provider: ${err instanceof Error ? err.message : String(err)}`)
          return false
        }
        if ('pendingHandoffFrom' in restored) {
          if (restored.marker) {
            appendMessage(sessionId, {
              id: restored.marker.id,
              role: 'system',
              content: restored.marker.content,
              timestamp: restored.marker.timestamp,
            })
          }
        } else {
          // Persisted in-chat marker: an agent swap starts the new adapter cold,
          // so make the switch - and its cost - visible and auditable.
          if (hasPriorMessages && prevType !== t) {
            const marker: ChatMessage = {
              id: markerId,
              role: 'system',
              content: `${AGENT_SWITCH_MARKER_PREFIX} ${agentLabel(prevType)} → ${agentLabel(t)}`,
              timestamp: Date.now(),
            }
            appendMessage(sessionId, marker)
            window.api.app
              .saveMessage({
                id: marker.id,
                conversationId: sessionId,
                role: marker.role,
                content: marker.content,
              })
              .catch((err) => {
                log.warn(`failed to persist agent-swap marker for ${sessionId}`, err)
              })
          }
          // Folded through the persisted flag so a chain of switches keeps the
          // ORIGINAL source, and switching back to it clears the flag (that
          // provider resumes its own native context).
          try {
            const { from: existing } = await window.api.app.getConversationPendingHandoff(sessionId)
            const next = nextPendingHandoffFrom(existing, prevType, t, hasPriorMessages)
            if (next !== existing) {
              await window.api.app.setConversationPendingHandoff(sessionId, next)
            }
          } catch (err) {
            log.warn('failed to schedule context handoff', err)
          }
        }
        // Write-through to the store so other consumers (sidebar
        // session badges, command-palette filters) see the new agent type
        // immediately. setAgentType also clears the stored `model` - a model
        // id from one provider almost never round-trips to another (e.g.
        // OpenCode's `nvidia-nim/z-ai/glm-5.1` is meaningless on Codex), and
        // leaving the orphan id in place caused ModelPicker to fall into
        // its "custom" branch on the new agent. The backend then hands back the
        // model this chat last used on `t`, if any.
        applyProviderSelection(sessionId, t, restored)
        providerStartedRef.current.delete(sessionId)
        agentStartedRef.current.delete(sessionId)
        await window.api.provider?.stopSession?.(sessionId).catch((err) => {
          log.warn(`stopSession failed for ${sessionId} during agent switch`, err)
        })
        messageLifecycle.settleThread(sessionId)
        return true
      } finally {
        useChatWaitStore.getState().finish(sessionId)
        switchSpan.end()
      }
    },
    [opening, sessionId, agentType, instanceId, activeSession?.messages?.length, appendMessage],
  )

  // Existing sessions rotate atomically on the backend: it owns stop/start,
  // native-context migration, persistence, and rollback. A conversation that
  // has never started can still save its initial profile locally.
  const handleInstanceChange = useCallback(
    async (nextInstanceId: string | undefined) => {
      if (opening || !sessionId || !nextInstanceId || useChatWaitStore.getState().waits[sessionId]?.pending) return
      const prevInstanceId = instanceId
      const queued = useQueuedSwitchStore.getState()
      // A pick made now replaces one that waits for the turn to end.
      queued.cancel(sessionId)
      if (prevInstanceId === nextInstanceId) return
      // A draft has no conversation row and no session yet: the materializer
      // reads the choice from the store when it creates the chat.
      if (isDraftSessionId(sessionId)) {
        storeSetInstanceId(sessionId, nextInstanceId)
        return
      }
      const account =
        useProviderInstanceStore.getState().instances.find((i) => i.id === nextInstanceId)?.displayName ??
        nextInstanceId
      // The switch restarts the session, which would end the running turn: wait for its end instead.
      const turnRunning = () => {
        const live = useAgentStore.getState().sessions.find((s) => s.id === sessionId)?.status
        return live === 'running' || live === 'thinking'
      }
      if (turnRunning()) {
        queued.queue(sessionId, nextInstanceId, account)
        return
      }
      useChatWaitStore.getState().begin(sessionId, `Switching to ${account}...`)
      const switchSpan = perfSpan('provider.switch.action', { thread: sessionId, kind: 'profile' })
      try {
        let result
        try {
          result = await window.api.provider.switchInstance(sessionId, {
            targetInstanceId: nextInstanceId,
            expectedCurrentInstanceId: prevInstanceId ?? null,
          })
          if (!result.ok && result.code === 'context-conflict') {
            const startFresh = await confirm({
              title: result.message,
              body: 'The current profile is still active. Start the selected profile as a fresh native session and carry the visible conversation into the next turn?',
              confirmLabel: 'Start fresh',
            })
            if (!startFresh) {
              cancelHeldSends(sessionId)
              return
            }
            result = await window.api.provider.switchInstance(sessionId, {
              targetInstanceId: nextInstanceId,
              expectedCurrentInstanceId: prevInstanceId ?? null,
              onContextConflict: 'start-fresh',
            })
          }
        } catch (err) {
          log.warn('profile switch failed', err)
          useChatWaitStore
            .getState()
            .fail(sessionId, `Could not switch to ${account}: ${err instanceof Error ? err.message : String(err)}`)
          return
        }
        if (!result.ok) {
          if (result.currentInstanceId !== prevInstanceId) {
            storeSetInstanceId(sessionId, result.currentInstanceId ?? undefined)
          }
          // The turn started while the switch was on its way: wait for its end too. A busy
          // answer with no running turn (messages held after a limit or Stop) is shown as a failure.
          if (result.code === 'busy' && turnRunning()) {
            queued.queue(sessionId, nextInstanceId, account)
            return
          }
          if (result.code !== 'context-unavailable') {
            // Only the composer status line: a System row in the timeline as well said it twice.
            useChatWaitStore.getState().fail(sessionId, `Could not switch to ${account}: ${result.message}`)
            return
          }
          // No live backend session exists yet. This is the only safe DB-only
          // path; a per-component ref cannot prove liveness in another panel,
          // renderer process, or phone client.
          try {
            await window.api.app.setConversationProviderInstanceId(sessionId, nextInstanceId)
          } catch (err) {
            log.warn('could not save the initial profile', err)
            useChatWaitStore.getState().fail(sessionId, 'Could not save the selected profile.')
            return
          }
        }
        storeSetInstanceId(sessionId, nextInstanceId)
        // Machine default too, so a phone-started session picks the profile the
        // user actually works with rather than `<agent-type>-default`. Scoped to
        // this agent - the unscoped key used to hand a Codex pick to the next
        // Claude/OpenCode session that started with no instance of its own.
        window.api.settings
          ?.set?.(defaultInstanceSettingKey(agentType), nextInstanceId)
          .catch((err: unknown) => log.warn('could not save the default profile', err))
        // Record a rotation marker in the chat stream - only when there's
        // actually a prior conversation to attribute (skip on freshly-opened
        // sessions where the picker is just being set up).
        const hasPriorMessages = (activeSession?.messages?.length ?? 0) > 0
        if (hasPriorMessages && prevInstanceId !== nextInstanceId) {
          const instances = useProviderInstanceStore.getState().instances
          const fromName =
            instances.find((i) => i.id === prevInstanceId)?.displayName ?? prevInstanceId ?? 'previous instance'
          const toName = instances.find((i) => i.id === nextInstanceId)?.displayName ?? nextInstanceId ?? 'default'
          const marker: ChatMessage = {
            id: `rotation_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            role: 'system',
            content: `${ROTATION_MARKER_PREFIX} ${fromName} → ${toName}`,
            timestamp: Date.now(),
          }
          appendMessage(sessionId, marker)
          window.api.app
            .saveMessage({
              id: marker.id,
              conversationId: sessionId,
              role: marker.role,
              content: marker.content,
            })
            .catch((err) => {
              log.warn(`failed to persist instance-rotation marker for ${sessionId}`, err)
            })
        }
        // The new instance may map to a different remote config dir - drop the
        // machine's cached auth verdicts so the banner re-probes under it.
        const machineForSession = useAgentStore.getState().sessions.find((s) => s.id === sessionId)?.machineId
        if (machineForSession && machineForSession !== 'local') invalidateRemoteAuthCache(machineForSession)
      } finally {
        useChatWaitStore.getState().finish(sessionId)
        switchSpan.end()
      }
    },
    [opening, sessionId, storeSetInstanceId, instanceId, activeSession?.messages?.length, appendMessage, agentType],
  )

  // ── Provider event listener (new SDK bridge) ──────────────────

  // Streaming preference + per-panel buffer. Read once on mount; toggle
  // changes take effect on the next session switch. When OFF, content
  // events accumulate in the buffer and flush on turn.completed.
  const streamingEnabledRef = useRef<boolean>(true)
  useEffect(() => {
    isAssistantStreamingEnabled().then((v) => {
      streamingEnabledRef.current = v
    })
  }, [])

  // Streaming-ON path: coalesce cumulative content snapshots to ~30fps
  // before they hit the store (per-token commits re-rendered the streaming
  // bubble per delta). Ordering contract lives in services/contentCoalescer.
  const contentCoalescerRef = useRef<ContentCoalescer | null>(null)
  if (!contentCoalescerRef.current) {
    contentCoalescerRef.current = createContentCoalescer(({ threadId, messageId, text, append }) =>
      upsertAssistantContent(threadId, messageId, { text, append }),
    )
  }
  useEffect(() => () => contentCoalescerRef.current?.dispose(), [])

  useEffect(() => {
    if (!window.api.provider?.onEvent) {
      return
    }

    // onProviderEvent drops cross-machine bleed (same threadId on two machines).
    const removeProvider = onReducedProviderEvent((event) => {
      const tid = event.threadId
      if (!tid) return
      prepareRuntimeEventLifecycle(event, messageLifecycle, (threadId) =>
        contentCoalescerRef.current?.flushThread(threadId),
      )

      reduceProviderEvent(event, {
        streamingEnabled: streamingEnabledRef.current,
        coalescer: contentCoalescerRef.current,
      })
      finishRuntimeEventLifecycle(event, messageLifecycle)
    })
    return () => removeProvider()
  }, [])

  // ── Approval handler ──────────────────────────────────────────
  // Rejections propagate to the card so it can re-enable its buttons.
  const handleApproval = useCallback(
    async (requestId: string, decision: 'approve' | 'deny', note?: string, response?: HostWriteResponse) => {
      if (!sessionId) return
      try {
        await window.api.provider?.respondToRequest(sessionId, requestId, decision, response)
      } catch (err) {
        log.warn('respondToRequest failed', { requestId, decision, err })
        expireIfRefused(sessionId, requestId, err)
        appendMessage(sessionId, {
          id: `error_${Date.now()}`,
          role: 'system',
          content: `Failed to ${decision === 'approve' ? 'approve' : 'deny'} the request: ${err instanceof Error ? err.message : String(err)}`,
          timestamp: Date.now(),
        })
        throw err
      }
      // Queue the note only once the decision landed - a failed decision
      // with a queued note would send a dangling follow-up message.
      if (note) {
        pendingNoteRef.current = { sessionId, text: note }
      }
    },
    [sessionId, appendMessage],
  )

  const handleAnswerQuestion = useCallback(
    async (requestId: string, answers: string[][]) => {
      if (!sessionId) return
      try {
        await window.api.provider?.answerQuestion?.(sessionId, requestId, answers)
      } catch (err) {
        log.warn('answerQuestion failed', { requestId, err })
        expireIfRefused(sessionId, requestId, err)
        appendMessage(sessionId, {
          id: `error_${Date.now()}`,
          role: 'system',
          content: `Failed to submit answer: ${err instanceof Error ? err.message : String(err)}`,
          timestamp: Date.now(),
        })
        throw err
      }
    },
    [sessionId, appendMessage],
  )

  // Rejections propagate to the card, which shows the inline error and
  // stays actionable so the user can retry.
  const handleFileDiffResolve = useCallback(
    async (messageId: string, status: 'accepted' | 'rejected' | 'partial', contentToWrite: string | null) => {
      if (!sessionId) return
      const sess = useAgentStore.getState().sessions.find((s) => s.id === sessionId)
      const fd = sess?.messages.find((m) => m.id === messageId)?.fileDiff
      if (!fd) return
      const persist = () => {
        updateMessage(sessionId, messageId, { fileDiff: { ...fd, status } })
        window.api.app.setFileDiffStatus(sessionId, messageId, status).catch((err) => {
          log.warn('failed to store the file-diff decision', { relPath: fd.relPath, err })
        })
      }
      // 'accepted' = keep the agent's changes; disk already holds them.
      if (contentToWrite === null) {
        persist()
        return
      }
      if (fd.noRevert) throw new Error(fileDiffNoRevertMessage(fd.noRevert))
      // Rejecting an agent-*added* file means it shouldn't exist - delete it
      // rather than leaving a stray empty file.
      // Only over what the agent wrote: a card reopened from history may be
      // older than later edits to the same file.
      const writeBack =
        fd.changeKind === 'add' && status === 'rejected'
          ? window.api.files.deleteFile(fd.repoRoot, fd.relPath, { content: fd.newContent })
          : window.api.files.writeFile(fd.repoRoot, fd.relPath, contentToWrite, undefined, {
              content: fd.changeKind === 'delete' ? null : fd.newContent,
            })
      let res: Awaited<typeof writeBack>
      try {
        res = await writeBack
      } catch (err) {
        log.warn('file-diff write-back threw', { relPath: fd.relPath, err })
        throw err
      }
      if (!res.ok) {
        // Don't persist the status - leave the card actionable so the user
        // can retry rather than silently believing the revert landed.
        log.warn('file-diff write-back failed', {
          relPath: fd.relPath,
          conflict: 'conflict' in res ? res.conflict : undefined,
          error: res.error,
        })
        throw new Error(
          'conflict' in res && res.conflict ? 'file changed on disk after the diff was captured' : res.error,
        )
      }
      persist()
    },
    [sessionId, updateMessage],
  )

  const handlePlanAction = useCallback(
    (_planId: string, action: 'implement' | 'iterate') => {
      if (!sessionId) return
      // Switch session out of plan mode and send an appropriate follow-up
      if (action === 'implement') {
        storeSetRuntimeMode(sessionId, 'sandbox')
        window.api.provider?.setRuntimeMode?.(sessionId, 'sandbox').catch((err) => {
          log.warn('setRuntimeMode failed before implementing plan', err)
        })
        setTimeout(() => {
          const text = 'Implement the plan you proposed.'
          void submitProgrammaticTurn(text, handleSend, (_rejectedText, error) => {
            appendMessage(sessionId, {
              id: `error_${Date.now()}`,
              role: 'system',
              content: `Plan implementation was not sent: ${error}`,
              timestamp: Date.now(),
            })
          })
        }, 50)
      } else {
        setTimeout(() => {
          // Focus the chat input so user can iterate on the plan
          focusComposer(sessionId)
        }, 50)
      }
      // handleSend is defined below; safe as long as sessionId/deps are right
    },
    [sessionId, storeSetRuntimeMode, appendMessage],
  )

  // Flush a pending approval note once the agent is idle again
  useEffect(() => {
    const pending = pendingNoteRef.current
    if (!pending) return
    if (status !== 'idle') return
    if (pending.sessionId !== sessionId) return
    pendingNoteRef.current = null
    // Send via the existing handleSend path so UI + provider see it
    setTimeout(() => {
      void submitProgrammaticTurn(pending.text, handleSend, (text, error) => {
        useDraftStore.getState().appendDraft(pending.sessionId, text)
        appendMessage(pending.sessionId, {
          id: `error_${Date.now()}`,
          role: 'system',
          content: `Approval note was not sent and was restored to the composer: ${error}`,
          timestamp: Date.now(),
        })
      })
    }, 100)
    // handleSend isn't in deps since we don't want to re-fire - it's called once
  }, [status, sessionId, appendMessage])

  // ── Rename handler ────────────────────────────────────────────
  const startRename = useCallback(() => {
    setEditTitleValue(chatTitle)
    setEditingTitle(true)
    setTimeout(() => titleInputRef.current?.select(), 0)
  }, [chatTitle])

  const commitRename = useCallback(() => {
    const trimmed = editTitleValue.trim()
    if (trimmed && sessionId) {
      setTitle(sessionId, trimmed)
      window.api.app.renameConversation(sessionId, trimmed).catch((err) => {
        log.warn(`renameConversation failed for ${sessionId} - optimistic title may not persist`, err)
      })
      emitSessionRename(sessionId, trimmed)
    }
    setEditingTitle(false)
  }, [editTitleValue, sessionId, setTitle])

  // Listen for renames from other places (Sidebar) and update agent-store
  useEffect(() => {
    return onSessionRename((sid, title) => {
      setTitle(sid, title)
    })
  }, [setTitle])

  // ── Send handler ──────────────────────────────────────────────
  // The first message of a chat that started as a draft. Sent once, through
  // the ordinary path, by whichever pane shows the new session first.
  const handleSendRef = useRef<typeof handleSend | null>(null)
  useEffect(() => {
    if (!sessionId || isDraftSessionId(sessionId)) return
    const parked = takeFirstSend(sessionId)
    if (!parked) return
    if (!parked.keepDraft) useDraftStore.getState().clearDraft(parked.draftId)
    // The draft id is reused by the next draft for this project, so terminals
    // opened in this one must go with it rather than reappear there.
    // They are closed, not moved: moving is only right for a project checkout.
    useTerminalStore.getState().clearSessionLayout(parked.draftId)
    useAgentStore.getState().removeSession(parked.draftId)
    void handleSendRef.current?.(parked.message, undefined, parked.images, parked.extras).then((result) => {
      if (result.accepted) return
      if (!useDraftStore.getState().getDraft(sessionId)) useDraftStore.getState().setDraft(sessionId, parked.message)
      log.warn('first send from draft was not accepted', result.error)
    })
  }, [sessionId])

  const handleSend = useCallback(
    async (
      message: string,
      delivery?: string,
      images?: Array<{ file: File; previewUrl: string }>,
      extras?: {
        origin?: string
        confirmedRecoveryOrigin?: string
        displayBody?: string
        pillsMeta?: UserMessagePillsMeta
      },
    ): Promise<ChatSendResult> => {
      if (!sessionId) return { accepted: false, error: 'This chat is no longer available.' }
      // Still opening or switching: hold the message as a queued row and send
      // it when the wait ends (services/held-sends).
      if (sendMustWait(opening !== undefined, useChatWaitStore.getState().waits[sessionId])) {
        holdSend(sessionId, { message, delivery, images, extras })
        return { accepted: true }
      }
      // A draft has no conversation yet: the first send creates one and the
      // message follows it there (services/draftChat).
      if (isDraftSessionId(sessionId)) {
        return materializeDraft(sessionId, { message, images, extras })
      }

      // `/send-to <session>: <text>` hands the text to another live session
      // instead of this one's agent, so it is intercepted before every other
      // send concern. Rejections stay in the composer so the source text and
      // attachments remain editable.
      const sendTo = parseSendTo(message)
      if (sendTo) {
        const fail = (error: string): ChatSendResult => ({ accepted: false, error })
        if (!sendTo.ok) return fail(sendTo.error)
        if (images && images.length > 0) {
          return fail('Images cannot be sent with /send-to. Send the text on its own.')
        }
        const store = useAgentStore.getState()
        const target = resolveSendToTarget(
          sendTo.target,
          store.sessions
            .filter((s) => !s.draft)
            .map((s) => ({ id: s.id, title: s.title ?? s.id, machineId: s.machineId })),
          sessionId,
        )
        if (!target.ok) return fail(target.error)
        try {
          await window.api.provider.deliverPeerMessage({
            fromThreadId: sessionId,
            fromLabel: store.sessions.find((s) => s.id === sessionId)?.title ?? sessionId,
            targetThreadId: target.id,
            text: sendTo.text,
          })
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err))
        }
        return { accepted: true }
      }

      // `/link <session>` and `/unlink [session]` change who this chat's agent
      // may message back and forth. The backend holds the link; the banner
      // follows its broadcast.
      const linkCommand = parseLinkCommand(message)
      if (linkCommand) {
        const fail = (error: string): ChatSendResult => ({ accepted: false, error })
        if (!linkCommand.ok) return fail(linkCommand.error)
        try {
          if (linkCommand.kind === 'link') {
            const store = useAgentStore.getState()
            const target = resolveLinkTarget(
              linkCommand,
              store.sessions
                .filter((s) => !s.draft)
                .map((s) => ({ id: s.id, title: s.title ?? s.id, machineId: s.machineId })),
              sessionId,
            )
            if (!target.ok) return fail(target.error)
            await window.api.provider.linkPeer({
              threadId: sessionId,
              peerThreadId: target.id,
              ...(target.messages !== undefined ? { messages: target.messages } : {}),
              ...(target.windowMs !== undefined ? { windowMs: target.windowMs } : {}),
            })
            return { accepted: true }
          }
          if (linkCommand.target === null) {
            await window.api.provider.unlinkPeer({ threadId: sessionId })
            return { accepted: true }
          }
          const links = await window.api.provider.listPeerLinks({ threadId: sessionId })
          if (links.length === 0) return fail('This chat has no links.')
          const target = resolveSendToTarget(
            linkCommand.target,
            links.map((l) => ({ id: l.peerThreadId, title: l.title })),
            sessionId,
          )
          if (!target.ok) return fail(target.error)
          await window.api.provider.unlinkPeer({ threadId: sessionId, peerThreadId: target.id })
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err))
        }
        return { accepted: true }
      }

      // Prepare sequentially so removing the count cap cannot fan out an
      // unbounded number of canvas/base64 allocations. Validate the growing
      // aggregate after every image and stop as soon as the 3 MiB wire budget
      // is crossed. Nothing below this point may mutate transcript, handoff,
      // provider, or persistence state until this succeeds.
      let messageImages: import('@shared/types').MessageImage[] | undefined
      if (images && images.length > 0) {
        const prepared: import('@shared/types').MessageImage[] = []
        let remaining = MESSAGE_IMAGE_WIRE_BUDGET
        try {
          for (const img of images) {
            let fitted: Awaited<ReturnType<typeof fitImageToBudget>>
            try {
              fitted = await fitImageToBudget(img.file, remaining)
            } catch (err) {
              log.warn('image resize failed', { name: img.file.name, err })
              fitted = { ok: false, reason: 'unreadable' }
            }
            if (!fitted.ok) throw new Error(imageRefusalMessage(img.file.name || 'An image', fitted.reason))
            const dataUrl = fitted.dataUrl
            remaining -= dataUrl.length
            const mimeType = dataUrl.slice(5, dataUrl.indexOf(';')) || img.file.type
            prepared.push({ url: dataUrl, mimeType, name: img.file.name })
            validateUserMessageImages(prepared)
          }
          messageImages = validateUserMessageImages(prepared)
        } catch (error) {
          const imageError = error instanceof Error ? error.message : String(error)
          return { accepted: false, error: imageError }
        }
      }

      // Mid-turn admission happens only after image validation. OpenCode
      // cannot accept another prompt while busy, so keep this draft editable
      // instead of treating an in-memory queue as backend acceptance.
      const liveStatus = useAgentStore.getState().sessions.find((s) => s.id === sessionId)?.status
      const busy = liveStatus === 'running' || liveStatus === 'thinking'
      // A queued send is held by the backend until the turn ends, so it may pass.
      if (busy && speaksAcp(agentType) && delivery !== 'queue') {
        return {
          accepted: false,
          error: `${agentLabel(agentType)} is still working. Your text and attachments are preserved; send again when it finishes.`,
        }
      }

      // Cross-provider context handoff. A pending flag - set by an agent
      // switch over existing history, or by a degraded Codex / OpenCode
      // fork - means the current adapter has never seen the visible
      // transcript. The backend prefixes this turn with it and clears the
      // flag in the acceptance transaction; an older backend
      // (`backendBuilds` absent) leaves the prefixing to this client.
      let wireMessage = message
      let pendingHandoffFrom: string | null = null
      let handoff: UserTurnSubmissionV1['handoff']
      try {
        const pending = await window.api.app.getConversationPendingHandoff(sessionId)
        if (!pending.backendBuilds) pendingHandoffFrom = pending.from
      } catch (err) {
        log.warn('pending-handoff read failed, sending without preamble', err)
      }
      if (pendingHandoffFrom && isHandoffSource(pendingHandoffFrom)) {
        // The preamble replays the whole chat, not just the open window, so
        // a partial history must not reach the new agent as its context.
        if (!(await ensureFullHistory(sessionId))) {
          return {
            accepted: false,
            error:
              'The full conversation could not be loaded for the context handoff. Your text and attachments are preserved; send again.',
          }
        }
        // Live read - the closure's `messages` lags in-place streamed edits.
        const history = useAgentStore.getState().sessions.find((s) => s.id === sessionId)?.messages ?? []
        const handoffSpan = perfSpan('handoff.build', { thread: sessionId, messages: history.length })
        const plan = planTurnHandoff({
          messages: history,
          pendingFrom: pendingHandoffFrom,
          target: agentType as AgentProvider,
          resumedNatively: false,
        })
        handoffSpan.end({ characters: plan.preamble?.length ?? 0 })
        if (plan.preamble) {
          wireMessage = `${plan.preamble}\n\n${message}`
          handoff = { expectedFrom: pendingHandoffFrom, markerId: '', markerText: plan.markerText }
        }
      }
      const handoffInjected = wireMessage !== message
      // Unresolved: no mode goes to the backend, on the turn or the start, so it picks the project's.
      const modeToSend = runtimeModeToSend(useAgentStore.getState().sessions.find((s) => s.id === sessionId))

      const origin =
        extras?.origin ??
        desktopTurnAttempts.originFor(
          sessionId,
          desktopComposerFingerprint({
            message,
            runtimeMode,
            images: images?.map((image) => ({
              name: image.file.name,
              size: image.file.size,
              type: image.file.type,
              lastModified: image.file.lastModified,
            })),
            extras,
          }),
        )
      if (handoff) handoff.markerId = `handoff_${origin}`

      const turn = desktopPreparedTurns.prepare({
        version: 1,
        threadId: sessionId,
        origin,
        providerText: wireMessage,
        displayBody: handoffInjected ? (extras?.displayBody ?? message) : extras?.displayBody,
        pillsMeta: handoffInjected ? (extras?.pillsMeta ?? {}) : extras?.pillsMeta,
        images: messageImages,
        runtimeMode: modeToSend,
        handoff,
        autoTitleText: message,
        // The backend holds a queued message until the running turn ends.
        ...(delivery === 'queue' ? { delivery: 'queue' as const } : {}),
      })

      // Immediate but honest feedback: this row is keyed exactly like the
      // canonical echo, yet remains renderer-only and visibly pending until
      // the backend commits acceptance. A cold provider start can take over a
      // second (and longer remotely), so withholding all feedback made idle
      // sends look queued or lost.
      const pendingMessage = pendingDesktopUserMessage(turn)

      // Start only after image preparation and validation. A definite startup
      // rejection leaves the composer intact and does not create a false user
      // turn or a persisted system bubble.
      const providerApi = window.api.provider
      const providerKind = providerKindFor(agentType)
      const effectiveMode = modeToSend

      const submissionDependencies: DesktopTurnSubmissionDependencies = {
        startSession: async () => {
          if (providerStartedRef.current.has(sessionId)) return
          providerStartedRef.current.add(sessionId)
          useChatWaitStore.getState().begin(sessionId, `Starting ${agentLabel(agentType)}...`)
          try {
            const sessionForCwd = useAgentStore.getState().sessions.find((s) => s.id === sessionId)
            if (projectPath && isProjectCloning(sessionForCwd?.machineId ?? 'local', projectPath)) {
              useChatWaitStore.getState().begin(sessionId, 'Waiting for the clone to finish...')
              await waitForProjectClone(sessionForCwd?.machineId ?? 'local', projectPath)
              useChatWaitStore.getState().begin(sessionId, `Starting ${agentLabel(agentType)}...`)
            }
            const linkedCard = useKanbanStore.getState().findByConversationId(sessionId)
            const cwd = sessionForCwd?.worktreePath ?? linkedCard?.worktreePath ?? projectPath ?? '.'
            window.api.routing.bind(sessionId, sessionForCwd?.machineId ?? 'local')
            const started = await providerApi.startSession({
              threadId: sessionId,
              provider: providerKind,
              cwd,
              runtimeMode: effectiveMode,
              resumeSessionId,
              model: model || undefined,
              reasoningEffort,
              instanceId,
            })
            adoptStartedRuntimeMode(sessionId, started)
          } catch (error) {
            log.warn('session start failed', error)
            providerStartedRef.current.delete(sessionId)
            updateStatus(sessionId, 'idle')
            useChatWaitStore
              .getState()
              .fail(
                sessionId,
                `Could not start ${agentLabel(agentType)}: ${error instanceof Error ? error.message : String(error)}`,
              )
            throw error
          } finally {
            useChatWaitStore.getState().finish(sessionId)
          }
        },
        submit: (submission) => providerApi.submitUserTurn(submission),
      }
      const confirmedRecoveryOrigin = extras?.confirmedRecoveryOrigin
      if (confirmedRecoveryOrigin && confirmedRecoveryOrigin !== origin) {
        let resolution
        try {
          resolution = await providerApi.resolveUserTurn({
            version: 1,
            threadId: sessionId,
            origin: confirmedRecoveryOrigin,
            action: 'abandon',
          })
        } catch (error) {
          return {
            accepted: false,
            error: `Could not resolve unconfirmed delivery: ${error instanceof Error ? error.message : String(error)}`,
            delivery: 'ambiguous',
            recoveryOrigin: confirmedRecoveryOrigin,
          }
        }
        if (!desktopRecoveryResolutionAllowsSend(resolution.status)) {
          return {
            accepted: false,
            error: 'reason' in resolution ? resolution.reason : 'The earlier delivery is still unresolved.',
            delivery: 'ambiguous',
            recoveryOrigin: confirmedRecoveryOrigin,
          }
        }
        if (resolution.status === 'completed') {
          const recoveredTurn = desktopPreparedTurns.get(sessionId, confirmedRecoveryOrigin)
          if (recoveredTurn) {
            const replay = await submitDesktopUserTurn(recoveredTurn, submissionDependencies)
            if (!replay.accepted) {
              return {
                accepted: false,
                error: replay.error,
                delivery: replay.delivery === 'pending' || replay.delivery === 'ambiguous' ? 'ambiguous' : 'rejected',
                recoveryOrigin: confirmedRecoveryOrigin,
              }
            }
          }
        }
        desktopTurnAttempts.accept(sessionId, confirmedRecoveryOrigin)
        desktopPreparedTurns.accept(sessionId, confirmedRecoveryOrigin)
      }

      // Reconcile an explicitly confirmed older delivery before inserting the
      // new optimistic row. A completed recovery can replay its canonical
      // echo, and transcript order must remain old turn then new turn.
      const pendingAlreadyExists = useAgentStore
        .getState()
        .sessions.find((session) => session.id === sessionId)
        ?.messages.some((candidate) => candidate.id === pendingMessage.id)
      if (pendingAlreadyExists) {
        updateMessage(sessionId, pendingMessage.id, pendingMessage)
      } else {
        appendMessage(sessionId, pendingMessage)
      }

      let outcome = await submitDesktopUserTurn(turn, submissionDependencies)
      if (!outcome.accepted && outcome.recoveryOrigin && outcome.recoveryOrigin !== origin) {
        const recoveryOrigin = outcome.recoveryOrigin
        const confirmed =
          extras?.confirmedRecoveryOrigin === recoveryOrigin ||
          (await confirm({
            title: 'An earlier message has unconfirmed delivery and is blocking this send.',
            body: 'Continue without resending the earlier message?',
            confirmLabel: 'Continue',
          }))
        if (confirmed) {
          let resolution
          try {
            resolution = await providerApi.resolveUserTurn({
              version: 1,
              threadId: sessionId,
              origin: recoveryOrigin,
              action: 'abandon',
            })
          } catch (error) {
            useAgentStore.getState().removeMessage(sessionId, pendingMessage.id)
            return {
              accepted: false,
              error: `Could not resolve unconfirmed delivery: ${error instanceof Error ? error.message : String(error)}`,
              delivery: 'ambiguous',
              recoveryOrigin,
            }
          }
          if (desktopRecoveryResolutionAllowsSend(resolution.status)) {
            // The recovered origin may be this pending row or an older row
            // blocking the new send. Preserve an abandoned attempt without
            // falsely presenting it as accepted; a completed record is
            // authoritative acceptance.
            desktopTurnAttempts.accept(sessionId, recoveryOrigin)
            desktopPreparedTurns.accept(sessionId, recoveryOrigin)
            outcome = await submitDesktopUserTurn(turn, submissionDependencies)
          } else {
            useAgentStore.getState().removeMessage(sessionId, pendingMessage.id)
            return {
              accepted: false,
              error: 'reason' in resolution ? resolution.reason : 'The earlier delivery is still unresolved.',
              delivery: 'ambiguous',
              recoveryOrigin,
            }
          }
        }
      }
      if (outcome.accepted) {
        // The accepted result is itself authoritative. Usually the canonical
        // event has already reconciled this row, but clearing here also covers
        // a renderer event lost between backend commit and IPC delivery.
        updateMessage(sessionId, pendingMessage.id, {
          deliveryState: undefined,
          timestamp: outcome.result.acceptedAt,
        })
        desktopTurnAttempts.accept(sessionId, origin)
        desktopPreparedTurns.accept(sessionId, origin)
        return { accepted: true }
      }
      if (!shouldRetainPreparedDesktopTurn(outcome.delivery)) {
        desktopTurnAttempts.accept(sessionId, origin)
        desktopPreparedTurns.accept(sessionId, origin)
      }
      useAgentStore.getState().removeMessage(sessionId, pendingMessage.id)
      return {
        accepted: false,
        error: outcome.error,
        delivery: shouldRetainPreparedDesktopTurn(outcome.delivery) ? 'ambiguous' : 'rejected',
      }
    },
    // `instanceId`, `model`, `reasoningEffort` matter on the FIRST send
    // after a session restart (e.g. instance chip switch resets
    // providerStartedRef, so the next send re-spawns with new opts). Without
    // these in the deps, the captured closure stays on the prior values and
    // the new session boots under the old credentials - visible as "instance
    // switch had no effect" in the registry log.
    [
      opening,
      sessionId,
      agentType,
      projectPath,
      runtimeMode,
      appendMessage,
      updateMessage,
      messages.length,
      resumeSessionId,
      setTitle,
      instanceId,
      model,
      reasoningEffort,
    ],
  )
  handleSendRef.current = handleSend

  // Send what was held during the wait once it ends, or hand it back to the
  // composer when the wait failed.
  const waitPending = wait?.pending === true
  const waitFailed = wait?.error === true
  const openingRef = useRef(false)
  const heldSends = useHeldSends(sessionId)
  openingRef.current = opening !== undefined
  useEffect(() => {
    if (!sessionId) return
    void settleHeldSends(
      sessionId,
      () => ({ opening: openingRef.current, wait: useChatWaitStore.getState().waits[sessionId] }),
      (...args) => handleSendRef.current?.(...args) ?? Promise.resolve({ accepted: false, error: 'This chat closed.' }),
      (error, ambiguous) =>
        appendMessage(sessionId, {
          id: `error_${Date.now()}`,
          role: 'system',
          content: ambiguous
            ? `A queued message may not have been delivered and is back in the composer. Check the chat before you send it again: ${error}`
            : `A queued message was not sent and is back in the composer: ${error}`,
          timestamp: Date.now(),
        }),
    )
  }, [sessionId, opening, waitPending, waitFailed, appendMessage])

  const {
    panelRef,
    searchOpen,
    findPrefill,
    chatSearchMatchInfo,
    handleChatSearchQuery,
    handleChatSearchNext,
    handleChatSearchPrev,
    handleChatSearchClose,
  } = useChatSearch({ messages, sessionId, sessionIdOverride, chatSlot })

  // A narrow header moves the Hub chip into its "..." menu (toolbar-steps.ts).
  const [headerRef, headerTier] = useContainerTier(toolbarTier)
  const hubEntry = hasSession ? hubOverflowEntry(hub) : null
  const headerOverflow = overflowedItems(hubEntry ? [{ ...hubEntry, hideBelow: 480 as const }] : [], headerTier)

  const interruptTurn = async () => {
    if (!sessionId) return
    // Stop takes back what is held for a switch or open, as Cancel does.
    if (cancelHeldSends(sessionId) && !providerStartedRef.current.has(sessionId)) return
    // No provider session was ever started (e.g. startSession failed) -
    // there is nothing in main to interrupt and no event will ever
    // arrive, so clear the stuck status locally instead of no-oping.
    if (!providerStartedRef.current.has(sessionId)) {
      messageLifecycle.settleThread(sessionId)
      updateStatus(sessionId, 'idle')
      return
    }
    try {
      const result = await window.api.provider?.interrupt?.(sessionId)
      contentCoalescerRef.current?.flushThread(sessionId)
      messageLifecycle.settleThread(sessionId)
      // No turn on the backend (its end fell into a resume gap): no
      // closing event will come, so clear the status here.
      if (interruptFoundNoTurn(result)) updateStatus(sessionId, 'idle')
    } catch (err) {
      log.warn('provider interrupt failed; stopping wedged session', { sessionId, err })
      await window.api.provider?.stopSession?.(sessionId).catch((stopErr: unknown) => {
        log.warn('provider recovery stop failed', { sessionId, err: stopErr })
      })
      providerStartedRef.current.delete(sessionId)
      agentStartedRef.current.delete(sessionId)
      contentCoalescerRef.current?.flushThread(sessionId)
      messageLifecycle.settleThread(sessionId)
      updateStatus(sessionId, 'idle')
    }
  }

  // Undo of a switch nothing was sent after: back to the agent, then the
  // account. The second step reads the handler of the render after the first,
  // and runs only when the first switched.
  const handleInstanceChangeRef = useRef(handleInstanceChange)
  handleInstanceChangeRef.current = handleInstanceChange
  const queuedSwitch = useQueuedSwitchStore((s) => (sessionId ? s.queued[sessionId] : undefined))
  // ponytail: applies while this chat is on screen; the queued pick only matters for its next message.
  useEffect(() => {
    if (!sessionId || opening || wait?.pending) return
    const next = useQueuedSwitchStore.getState().take(sessionId, status === 'running' || status === 'thinking')
    if (next) void handleInstanceChangeRef.current(next.instanceId)
  }, [sessionId, opening, status, queuedSwitch, wait?.pending])
  const undoSwitch = useCallback(
    async (undo: { agentType: AgentType | null; instanceId: string | null }) => {
      let account = undo.instanceId
      if (undo.agentType) {
        account ??= (sessionId && accountBeforeSwitchRef.current.get(`${sessionId}:${undo.agentType}`)) || null
        if (!(await handleAgentTypeChange(undo.agentType))) return
        await new Promise((resolve) => requestAnimationFrame(resolve))
      }
      if (account) await handleInstanceChangeRef.current(account)
    },
    [handleAgentTypeChange, sessionId],
  )

  const composer = (
    <>
      {/* Remote-auth preflight - warns at chat-open when this session's VM
          has no Claude credentials, instead of erroring at first send.
          Non-blocking; the START_SESSION backstop still guards the race. */}
      <RemoteAuthBanner
        sessionId={sessionId}
        machineId={activeSession?.machineId}
        agentType={agentType}
        instanceId={instanceId}
      />

      {sessionId && !(hub.self && hub.parent) && (
        <SwitchHint
          messages={messages}
          agentType={agentType}
          instanceId={instanceId}
          disabled={Boolean(wait?.pending) || status === 'running' || status === 'thinking'}
          onUndo={(undo) => void undoSwitch(undo)}
        />
      )}
      {sessionId && queuedSwitch && (
        <QueuedSwitchHint
          account={queuedSwitch.account}
          onUndo={() => useQueuedSwitchStore.getState().cancel(sessionId)}
        />
      )}

      {/* An open child is read-only: the banner takes the input's place. */}
      {hub.self && hub.parent ? (
        <>
          {statusBand && <div className="border-t border-[var(--border)]">{statusBand}</div>}
          {(status === 'running' || status === 'thinking') && (
            // The banner has its own Stop; this row says the child is working and for how long.
            <div className="flex shrink-0 px-[16px] py-[6px] text-[11px]">
              <ComposerWorkingIndicator sessionId={sessionId ?? null} activity="working" />
            </div>
          )}
          <ChildBanner
            parent={hub.parent}
            child={hub.self}
            onStop={status === 'running' || status === 'thinking' ? () => void interruptTurn() : undefined}
          />
        </>
      ) : (
        <ChatInput
          sessionId={sessionId}
          statusBand={statusBand}
          onSend={handleSend}
          disabled={!hasSession || status === 'exited'}
          placeholder={
            wait?.pending
              ? `${wait.label} You can keep typing.`
              : status === 'exited'
                ? 'Agent has exited. Start a new session.'
                : approvalHoldsTurn
                  ? 'Send a message to decline and redirect'
                  : !hasSession
                    ? (emptyPlaceholder ?? 'Click "+ New Chat" or select a session to start...')
                    : status === 'running' || status === 'thinking'
                      ? runningPlaceholder(activeSession?.type, followUpDefault)
                      : 'Message the agent...'
          }
          agentType={agentType}
          onAgentTypeChange={handleAgentTypeChange}
          instanceId={instanceId}
          onInstanceChange={handleInstanceChange}
          canChangeAgent={
            // Allow switching agent unless a turn is actively running. We
            // tear down the old provider session on switch so the next send
            // cleanly spins up a fresh one under the new provider.
            !hasSession || (status !== 'running' && status !== 'thinking')
          }
          runtimeMode={runtimeMode}
          onRuntimeModeChange={handleRuntimeModeChange}
          model={model}
          resolvedModel={resolvedModel}
          onModelChange={handleModelChange}
          reasoningEffort={reasoningEffort}
          onReasoningEffortChange={handleReasoningEffortChange}
          contextUsage={contextUsage}
          isRunning={status === 'running' || status === 'thinking'}
          onInterrupt={interruptTurn}
          activity={
            pendingDeliveryState === 'pending' && status === 'idle'
              ? 'sending'
              : status !== 'running' && status !== 'thinking'
                ? null
                : activeSession?.draft
                  ? 'creating'
                  : 'working'
          }
          onClearMessages={() => {
            if (!sessionId) return
            contentCoalescerRef.current?.flushThread(sessionId)
            messageLifecycle.settleThread(sessionId)
            clearMessages(sessionId)
          }}
          onArchive={() => {
            if (!sessionId) return
            // Removed once archived: a chat with child chats may refuse and open its settle card here instead.
            window.api.app
              .archiveConversation(sessionId, projectPath, chatTitle)
              .then(() => {
                messageLifecycle.settleThread(sessionId)
                removeSession(sessionId)
              })
              .catch((err) => {
                log.warn(`archiveConversation failed for ${sessionId}`, err)
                showArchiveRefusal(err)
              })
          }}
          onShowSlashHelp={() => setSlashHelpOpen(true)}
          onMergeBack={() => setMergeBackFor(sessionId ?? null)}
          leadingControl={landing?.composerLead}
        />
      )}
    </>
  )

  return (
    <div
      ref={panelRef}
      data-chat-panel="true"
      data-chat-slot={chatSlot}
      data-session-id={sessionId ?? undefined}
      data-focused={showFocusIndicator ? isVisiblyFocused : undefined}
      onFocusCapture={focusSlot}
      onPointerDown={focusSlot}
      className={cn(
        'relative flex h-full w-full flex-col bg-[var(--bg-primary)]',
        isVisiblyFocused && 'shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--accent)_46%,transparent)]',
      )}
    >
      {searchOpen && (
        <InPaneSearchBar
          key={findPrefill?.stamp ?? 'find'}
          initialValue={findPrefill?.query}
          onQuery={handleChatSearchQuery}
          onNext={handleChatSearchNext}
          onPrev={handleChatSearchPrev}
          onClose={handleChatSearchClose}
          matches={chatSearchMatchInfo}
          placeholder="Find in chat"
        />
      )}
      {landing ? (
        <div className="chat-landing">
          <div className="chat-landing-column">
            {landing.intro}
            {composer}
            {landing.after}
          </div>
          {landing.footer}
        </div>
      ) : (
        <>
          {/* ── Top bar: folder / chat name ──────────────────────── */}
          <Toolbar
            ref={headerRef}
            // The linked-PR control hides itself when the header is too narrow for it (container query).
            className="chat-panel-header min-h-[32px] shrink-0 gap-[6px] border-b border-[var(--border)] bg-[var(--bg-secondary)] px-[16px] py-[7px] text-[12px]"
          >
            {/* Plain identity breadcrumb; only consequential state receives color. The project crumb, then the
                branch, leave a narrow header (both are text; the branch is also in Details). */}
            {hasSession ? (
              <div className="chat-identity" title={projectPath}>
                {identity.breadcrumb.slice(0, -1).map((part, index) => (
                  <span className="chat-identity-parent" key={`${part}-${index}`}>
                    {part}
                    <span className="chat-identity-separator">/</span>
                  </span>
                ))}
                {editingTitle ? (
                  <input
                    ref={titleInputRef}
                    value={editTitleValue}
                    onChange={(e) => setEditTitleValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') commitRename()
                      if (e.key === 'Escape') setEditingTitle(false)
                    }}
                    onBlur={commitRename}
                    className="min-w-0 flex-[1_1_0%] rounded-[3px] border border-[var(--border-focus)] bg-[var(--bg-primary)] px-[6px] py-[1px] text-[12px] text-[var(--text-primary)] outline-none"
                  />
                ) : (
                  <span className="chat-identity-title" title={chatTitle}>
                    {chatTitle}
                  </span>
                )}
                {!editingTitle && (
                  <button
                    onClick={startRename}
                    className="flex shrink-0 cursor-pointer items-center border-0 bg-transparent px-[2px] py-0 text-[var(--text-muted)] opacity-50 transition-opacity duration-[120ms] hover:opacity-100"
                    title="Rename"
                  >
                    <svg
                      width="11"
                      height="11"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M12 20h9" />
                      <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
                    </svg>
                  </button>
                )}
                {identity.branch && (
                  <span
                    className="chat-identity-branch @max-[480px]/toolbar:hidden"
                    title={activeSession?.worktreePath ?? identity.branch}
                  >
                    {identity.branch}
                  </span>
                )}
              </div>
            ) : (
              <span className="font-[500] text-[var(--text-primary)]">Switchboard</span>
            )}

            <span className="flex-1" />
            {hasSession && (
              <ToolbarItem hideBelow={480}>
                <HubChip view={hub} />
              </ToolbarItem>
            )}

            {activeSession && (
              <>
                <LinkedPrControl sessionId={activeSession.id} />
                <ChatDetailsPopover
                  sessionId={activeSession.id}
                  machineId={activeSession.machineId}
                  machineName={remoteMachineName}
                  machineTransport={remoteMachine?.transportKind}
                  cwd={activeSession.worktreePath ?? projectPath ?? null}
                  instanceId={instanceId ?? defaultInstanceId(activeSession.type)}
                  contextUsage={contextUsage}
                />
              </>
            )}
            <ToolbarOverflow entries={headerOverflow} showBelow={480} side="bottom" align="end" />

            {otherSessionId && (
              <button
                type="button"
                onClick={copyPromptToOtherChat}
                disabled={!hasDraftPayload}
                aria-label="Copy prompt to other chat"
                title="Copy this draft and its attachments to the other chat for comparison"
                className="chat-header-action"
              >
                Copy prompt → other
              </button>
            )}

            {onOpenBeside && (
              <button
                type="button"
                onClick={onOpenBeside}
                aria-label="Open beside"
                title="Compare or delegate with two chats side by side"
                className="chat-header-action"
              >
                Open beside
              </button>
            )}

            {/* Right-panel close button (only shown when this is the secondary
                panel in dual-chat mode - passed via `onClose` prop) */}
            {onClose && (
              <button
                onClick={onClose}
                title="Close this panel (⌘⇧\\)"
                className="shrink-0 cursor-pointer rounded-[3px] border-0 bg-transparent px-[6px] py-[2px] text-[14px] leading-none text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                ×
              </button>
            )}

            {/* Status text. A running turn has none: the chat's own
                Working… row already says so. */}
            {hasSession && (activeSession?.draft || (status !== 'running' && status !== 'thinking')) && (
              <span
                className={cn(
                  'text-[11px] font-[400]',
                  status === 'error' ? 'text-[var(--error,#f85149)]' : 'text-[var(--text-muted)]',
                )}
              >
                {activeSession?.draft
                  ? status === 'running'
                    ? 'creating…'
                    : 'draft'
                  : status === 'idle' && pendingDeliveryState === 'pending'
                    ? 'sending…'
                    : status === 'idle'
                      ? 'ready'
                      : status}
              </span>
            )}
          </Toolbar>

          {activeSession?.forkMetadata && (
            <ForkLineageBanner
              metadata={activeSession.forkMetadata}
              onSendBack={sessionId && !activeSession.draft ? () => setMergeBackFor(sessionId) : undefined}
            />
          )}

          {sessionId && !activeSession?.draft && <PeerLinkBanner sessionId={sessionId} />}

          {offerCompaction && activeSession && (
            <CompactionOfferBanner
              usedTokens={activeSession.tokenUsage?.usedTokens ?? 0}
              onCompact={() => {
                void handleSend('/compact')
              }}
              onDismiss={() => setCompactionDismissedFor(activeSession.id)}
            />
          )}

          {/* Messages */}
          {/* A pending switch shows in the picker button and the composer; only a failure needs a row here. */}
          {wait?.error && <LoadingStatus label={wait.label} error />}
          {/* Always mounted, only its text changes: a live region inserted already filled is often not announced. */}
          <span role="status" aria-live="polite" className="sr-only">
            {wait?.pending ? wait.label : ''}
          </span>
          {opening ? (
            <>
              <ChatSkeleton label="Loading conversation..." />
              {/* The list is hidden while the chat opens, so its queued rows show here. */}
              {heldSends.length > 0 && sessionId && (
                <div className="flex max-h-[40%] shrink-0 flex-col items-end gap-[8px] overflow-y-auto px-6 pb-3">
                  {heldSends.map((send) => (
                    <div
                      key={send.messageId}
                      className="max-w-[80%] rounded-[10px] bg-[var(--bg-tertiary)] px-[12px] py-[8px] text-[13px] text-[var(--text-primary)]"
                    >
                      <div className="line-clamp-3 whitespace-pre-wrap break-words">
                        {queuedTurnComposerText(send.message, send.extras?.displayBody, send.extras?.pillsMeta)}
                      </div>
                      <QueuedTurnBar sessionId={sessionId} messageId={send.messageId} provider={agentType} local />
                    </div>
                  ))}
                </div>
              )}
            </>
          ) : (
            <MessageList
              messages={messages}
              sessionId={sessionId}
              visible={visible}
              busy={status === 'running' || status === 'thinking'}
              hasOlderHistory={Boolean(activeSession?.olderHistoryCursor)}
              agentType={activeSession?.type ?? agentType}
              onApproval={handleApproval}
              onAnswerQuestion={handleAnswerQuestion}
              onPlanAction={handlePlanAction}
              onFileDiffResolve={handleFileDiffResolve}
            />
          )}

          {composer}
        </>
      )}
      {mergeBackFor && mergeBackFor === sessionId && (
        <MergeBackDialog
          mode={{
            kind: 'send',
            forkSessionId: mergeBackFor,
            parentTitle: activeSession?.forkMetadata?.parentTitle ?? 'the parent chat',
          }}
          onClose={() => setMergeBackFor(null)}
        />
      )}
      {slashHelpOpen && <SlashHelpOverlay onClose={() => setSlashHelpOpen(false)} />}
    </div>
  )
}
