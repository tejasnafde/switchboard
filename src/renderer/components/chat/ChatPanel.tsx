import { cn } from '../../lib/utils'
import { ChatTitleText } from './ChatTitleText'
import { MachineIcon } from '../sidebar/MachineFilterChip'
import { machineIconKind } from '../sidebar/machine-filter'
import { useChatWaitStore } from '../../stores/chat-wait-store'
import { isProjectCloning, waitForProjectClone } from '../../services/project-clone'
import { cancelHeldSends, holdSend, moveHeldSends, sendMustWait, settleHeldSends } from '../../services/held-sends'
import { attachmentDisplayBody } from '@shared/attachments'
import { useChatStatusNotices } from './ChatStatusBand'
import { ComposerActionTray } from './ComposerActionTray'
import { blockingDecision, type ComposerNotice } from '../../services/composer-notices'
import { ChatSkeleton } from '../ui/chat-skeleton'
import { perfSpan } from '../../perf'
import { useState, useCallback, useRef, useEffect, useMemo, type ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useRenderCount } from '../../services/render-counter'
import type { HostWriteResponse } from '@shared/agent-host-writes'
import type { ReasoningEffort } from '@shared/models'
import { useAgentStore, adoptStartedRuntimeMode, runtimeModeToSend, type RuntimeMode } from '../../stores/agent-store'
import { ensureFullHistory } from '../../services/history-loader'
import { useDraftStore, type DraftPayload } from '../../stores/draft-store'
import { useTerminalStore } from '../../stores/terminal-store'
import { accountsFor, useProviderInstanceStore } from '../../stores/provider-instance-store'
import { setSettingOn } from '../../services/machine-accounts'
import { useMachineStore } from '../../stores/machine-store'
import { ROTATION_MARKER_PREFIX, AGENT_SWITCH_MARKER_PREFIX } from '@shared/rotation-marker'
import { useSwitchNotice } from './SwitchHint'
import { useQueuedSwitchStore } from '../../stores/queued-switch-store'
import { isHandoffSource, nextPendingHandoffFrom, planTurnHandoff } from '@shared/handoff'
import { parseSendTo, resolveSendToTarget } from './send-to-command'
import { parseLinkCommand, resolveLinkTarget } from './link-command'
import { reduceProviderEvent, upsertAssistantContent } from './provider-event-reducer'
import { MessageList } from './MessageList'
import {
  applyProviderSelection,
  changeModel,
  changeReasoningEffort,
  changeRuntimeMode,
  instanceForAgent,
} from './chat-session-settings'
import { useChatSearch } from './useChatSearch'
import type { ChatFind } from '../../services/chat-find'
import { toggleTerminals } from '../../services/terminal-dock'
import { endTerminals } from '../../hooks/useTerminalLifecycle'
import { SlashHelpOverlay } from './SlashHelpOverlay'
import { ChatInput, type ChatSendResult } from './ChatInput'
import { chatIdentity } from './chat-identity'
import { useSignInNotice } from './useSignInNotice'
import { useRemoteAuthNotice, invalidateRemoteAuthCache } from './RemoteAuthBanner'
import { ForkLineageBanner } from './ForkLineageBanner'
import { CHAT_MOVE_CHANGED_EVENT, MovedChatBanner, useChatMoveField } from './MovedChatBanner'
import { takeOverMovedChat } from '../../services/chat-move'
import { isMoveReadOnly } from '@shared/chat-move'
import { MergeBackDialog } from './MergeBackDialog'
import { PeerLinkBanner } from './PeerLinkBanner'
import { compactionOfferKey, shouldOfferCompaction, type CompactionPolicy } from '@shared/compaction-offer'
import { isDraftSessionId } from '@shared/new-chat-draft'
import { canSteer, runningPlaceholder } from '@shared/turn-delivery'
import { firstSendAgentReady, firstSendDraft, materializeDraft, takeFirstSend } from '../../services/draft-chat'
import { ContextWindowMeter } from './ContextWindowMeter'
import { onSessionRename, emitSessionRename, onReducedProviderEvent } from '../../services/session-events'
import { assistantStreamingNow, isAssistantStreamingEnabled } from '../../services/streaming-pref'
import { createRendererLogger } from '../../logger'

const log = createRendererLogger('chat:panel')
import { createContentCoalescer, type ContentCoalescer } from '../../services/content-coalescer'
import {
  finishRuntimeEventLifecycle,
  messageLifecycle,
  prepareRuntimeEventLifecycle,
} from '../../services/message-lifecycle'
import { LinkedPrControl } from '../reviews/LinkedPrControl'
import { ChatDetailsPopover, ContextSummaryInline } from './ContextSummaryCard'
import { detailsCwd } from './chat-details-model'
import { shortcutLabel } from '@shared/shortcuts'
import { useElementWidth } from '../../hooks/useElementWidth'
import { summaryPlacement } from '../../services/context-panel'
import { PanelBottomIcon, PanelRightIcon, TreeIcon } from '../context/panel-icons'
import { useSubagentTree } from '../../stores/subagent-tree-store'
import { runningSubagentCount } from '@shared/subagent-tree'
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
import { imageRefusalMessage, imageShare, MESSAGE_IMAGE_WIRE_BUDGET } from '@shared/image-resize'
import { InPaneSearchBar } from '../InPaneSearchBar'
import { defaultInstanceId, agentLabel, type AgentProvider, type AgentType, type ChatMessage } from '@shared/types'
import { defaultInstanceSettingKey } from '@shared/session-defaults'
import { focusedPanelOf, useLayoutStore } from '../../stores/layout-store'
import { useFollowUpDefault } from '../../services/effective-settings'
import { focusComposer } from '../../services/composer-registry'
import { providerKindFor } from '@shared/types'
import { confirm } from '../ui/confirm'
import { Toolbar } from '../ui/toolbar'
import { isSyntheticOnlyMessage } from './SyntheticUserRow'
import { useHubView } from '../../stores/hub-store'
import { resolveFileDiff } from '../../services/file-diff-decision'
import { ChildBanner } from '../hub/ChildBanner'
import { showArchiveRefusal } from '../hub/hub-actions'

interface ChatPanelProps {
  /** Override the session this panel renders. */
  sessionIdOverride?: string | null
  /** The workspace's chat: renders the layout's chat and the one being opened. */
  workspace?: boolean
  visible?: boolean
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

const EMPTY_MESSAGES: ChatMessage[] = []

function lastUserDeliveryState(messages: readonly ChatMessage[]) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role === 'user' && !isSyntheticOnlyMessage(m)) return m.deliveryState
  }
  return undefined
}

function blockingFlags(messages: readonly ChatMessage[]): { approvalHoldsTurn: boolean; turnBlocked: boolean } {
  let approvalHoldsTurn = false
  let turnBlocked = false
  // Pending approvals/questions sit near the end of a conversation; scan backwards.
  for (let i = messages.length - 1; i >= 0; i--) {
    const decision = blockingDecision(messages[i])
    if (decision !== null) {
      turnBlocked = true
      if (decision === 'approval') {
        approvalHoldsTurn = true
        break
      }
    }
  }
  return { approvalHoldsTurn, turnBlocked }
}

/** Subscribes to the active chat's messages directly so streaming chunks do not re-render ChatPanel. */
function SessionMessageList({
  sessionId,
  visible,
  busy,
  hasOlderHistory,
  agentType,
  find,
  onApproval,
  onAnswerQuestion,
  onPlanAction,
  onFileDiffResolve,
}: {
  sessionId: string | null
  visible: boolean
  busy: boolean
  hasOlderHistory: boolean
  agentType: AgentType
  find: ChatFind | null
  onApproval: (
    requestId: string,
    decision: 'approve' | 'deny',
    note?: string,
    response?: HostWriteResponse,
  ) => void | Promise<void>
  onAnswerQuestion: (requestId: string, answers: string[][]) => void | Promise<void>
  onPlanAction: (planId: string, action: 'implement' | 'iterate') => void
  onFileDiffResolve: (
    messageId: string,
    status: 'accepted' | 'rejected' | 'partial',
    contentToWrite: string | null,
  ) => void | Promise<void>
}) {
  const messages = useAgentStore((s) =>
    sessionId ? (s.sessions.find((sess) => sess.id === sessionId)?.messages ?? EMPTY_MESSAGES) : EMPTY_MESSAGES,
  )
  return (
    <MessageList
      messages={messages}
      sessionId={sessionId}
      visible={visible}
      busy={busy}
      hasOlderHistory={hasOlderHistory}
      agentType={agentType}
      find={find}
      onApproval={onApproval}
      onAnswerQuestion={onAnswerQuestion}
      onPlanAction={onPlanAction}
      onFileDiffResolve={onFileDiffResolve}
    />
  )
}

/** Subscribes only to messages with an open blocking decision, staying quiet during streaming. */
function SessionActionTray({
  sessionId,
  opening,
  onApproval,
  onAnswerQuestion,
}: {
  sessionId: string | null
  opening: boolean
  onApproval: (
    requestId: string,
    decision: 'approve' | 'deny',
    note?: string,
    response?: HostWriteResponse,
  ) => void | Promise<void>
  onAnswerQuestion: (requestId: string, answers: string[][]) => void | Promise<void>
}) {
  const blocking = useAgentStore(
    useShallow((s) => {
      if (opening || !sessionId) return EMPTY_MESSAGES
      const msgs = s.sessions.find((sess) => sess.id === sessionId)?.messages
      if (!msgs || msgs.length === 0) return EMPTY_MESSAGES
      let list: ChatMessage[] | null = null
      for (let i = 0; i < msgs.length; i++) {
        if (blockingDecision(msgs[i]) !== null) {
          if (!list) list = []
          list.push(msgs[i])
        }
      }
      return list ?? EMPTY_MESSAGES
    }),
  )
  return <ComposerActionTray messages={blocking} onApproval={onApproval} onAnswerQuestion={onAnswerQuestion} />
}

export function ChatPanel({
  sessionIdOverride,
  workspace = false,
  visible = true,
  landing,
  emptyPlaceholder,
}: ChatPanelProps = {}) {
  useRenderCount('ChatPanel')
  const [editingTitle, setEditingTitle] = useState(false)
  const [editTitleValue, setEditTitleValue] = useState('')
  const titleInputRef = useRef<HTMLInputElement>(null)

  const workspaceSessionId = useLayoutStore((state) => (workspace ? state.primarySessionId : null))
  const opening = useChatWaitStore((s) => (workspace && !landing ? s.opening : undefined))
  // Select session metadata + scalar message summaries via useShallow instead of
  // the raw session object, so streaming text chunks into the newest message do
  // not re-render ChatPanel, ChatInput, Toolbar, or ContextSummaryInline.
  const activeSession = useAgentStore(
    useShallow((s) => {
      const resolvedId =
        opening?.id ??
        (landing ? sessionIdOverride : (sessionIdOverride ?? (workspace ? workspaceSessionId : s.activeSessionId)))
      const sess = s.sessions.find((candidate) => candidate.id === resolvedId)
      if (!sess) return undefined
      const msgs = opening ? EMPTY_MESSAGES : sess.messages
      const { approvalHoldsTurn, turnBlocked } = blockingFlags(msgs)
      return {
        id: sess.id,
        type: sess.type,
        title: sess.title,
        titlePending: sess.titlePending,
        status: sess.status,
        olderHistoryCursor: sess.olderHistoryCursor,
        projectPath: sess.projectPath,
        forkMetadata: sess.forkMetadata,
        machineId: sess.machineId,
        worktreePath: sess.worktreePath,
        worktreeBranch: sess.worktreeBranch,
        resumeSessionId: sess.resumeSessionId,
        runtimeMode: sess.runtimeMode,
        model: sess.model,
        resolvedModel: sess.resolvedModel,
        reasoningEffort: sess.reasoningEffort,
        instanceId: sess.instanceId,
        tokenUsage: sess.tokenUsage,
        draft: sess.draft,
        canSteer: sess.canSteer,
        messageCount: msgs.length,
        lastMessageAt: msgs.length ? msgs[msgs.length - 1].timestamp : undefined,
        pendingDeliveryState: lastUserDeliveryState(msgs),
        approvalHoldsTurn,
        turnBlocked,
      }
    }),
  )
  // From the session on mount: the landing hands a new chat's first send to a
  // freshly mounted panel, which must not start it as a default agent.
  const [agentType, setAgentType] = useState<AgentType>(() => activeSession?.type ?? 'claude-code')
  const activeSessionType = activeSession?.type
  // Per-action selectors (stable identities) instead of a bare useAgentStore(),
  // which subscribed ChatPanel to the whole store and re-rendered it on every
  // token of *other* sessions.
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

  const messageCount = opening ? 0 : (activeSession?.messageCount ?? 0)
  const status = activeSession?.status ?? 'idle'

  // Compaction nudge. A one-minute tick is what lets the banner appear on a
  // pane the user left alone for over an hour, since nothing else re-renders it.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(id)
  }, [])
  // The chat's account decides the mode and how long its prompt cache lasts.
  const [compactionPolicy, setCompactionPolicy] = useState<{ id: string; policy?: CompactionPolicy } | null>(null)
  const policySessionId = activeSession?.id
  useEffect(() => {
    if (!policySessionId) return
    let live = true
    window.api.provider
      .compactionPolicy(policySessionId)
      .then((policy) => {
        if (live) setCompactionPolicy({ id: policySessionId, policy: policy ?? undefined })
      })
      // An older backend has no such channel: the chip keeps its old rule.
      .catch((err: unknown) => {
        log.warn('reading the compaction policy failed', err)
        if (live) setCompactionPolicy({ id: policySessionId })
      })
    return () => {
      live = false
    }
  }, [policySessionId])
  // Keep holds for this idle period: a new message brings the chip back later.
  const [compactionKept, setCompactionKept] = useState<string | null>(null)
  const lastMessageAt = opening ? undefined : activeSession?.lastMessageAt
  const compactionKey = compactionOfferKey(activeSession?.id ?? '', lastMessageAt)
  // Not until the policy is read, so a chat set to Never never flashes the chip.
  const offerCompaction =
    compactionKey !== compactionKept &&
    compactionPolicy?.id === activeSession?.id &&
    shouldOfferCompaction({
      provider: activeSession?.type,
      usedTokens: activeSession?.tokenUsage?.usedTokens,
      lastMessageAt,
      busy: status === 'running' || status === 'thinking',
      now,
      policy: compactionPolicy?.policy,
    })
  const pendingDeliveryState = opening ? undefined : activeSession?.pendingDeliveryState
  // A send denies an approval the turn waits on (the backend does it). The
  // agent's own cards (host writes, child batches, peer sends) do not hold the
  // turn and are left open.
  const approvalHoldsTurn = opening ? false : Boolean(activeSession?.approvalHoldsTurn)
  const turnBlocked = opening ? false : Boolean(activeSession?.turnBlocked)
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
  const subagents = useSubagentTree(activeSession?.draft ? null : sessionId)
  const statusNotices = useChatStatusNotices({
    sessionId,
    primary: workspace,
    title: activeSession?.title ?? 'Untitled chat',
    machineId: activeSession?.machineId ?? 'local',
  })
  const remoteMachine = useMachineStore((state) => state.remotes.find((m) => m.id === activeSession?.machineId))
  // A chat that moved to another machine (or is moving) is read-only here.
  const moveField = useChatMoveField(activeSession?.machineId ?? 'local', activeSession?.draft ? null : sessionId)
  const movedAway = isMoveReadOnly(moveField)
  const moveFieldRef = useRef(moveField)
  moveFieldRef.current = moveField
  const activeMachineIdRef = useRef(activeSession?.machineId ?? 'local')
  activeMachineIdRef.current = activeSession?.machineId ?? 'local'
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
  const contextUsage = useMemo(
    () =>
      hasSession && activeSession?.tokenUsage
        ? { usedTokens: activeSession.tokenUsage.usedTokens, maxTokens: activeSession.tokenUsage.maxTokens ?? null }
        : undefined,
    [hasSession, activeSession?.tokenUsage],
  )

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
      // The tab of the agent already in use: a switch would stop the running turn and reset the account.
      if (t === agentType) return false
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
        const hasPriorMessages = messageCount > 0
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
    [opening, sessionId, agentType, instanceId, messageCount, appendMessage],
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
      // Names and the default come from the machine the chat runs on.
      const chatMachine = useAgentStore.getState().sessions.find((s) => s.id === sessionId)?.machineId
      const machineInstances = accountsFor(useProviderInstanceStore.getState(), chatMachine).instances
      const account = machineInstances.find((i) => i.id === nextInstanceId)?.displayName ?? nextInstanceId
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
        setSettingOn(
          window.api.routing.invokeOn,
          window.api.settings?.set,
          chatMachine,
          defaultInstanceSettingKey(agentType),
          nextInstanceId,
        ).catch((err: unknown) => log.warn('could not save the default profile', err))
        // Record a rotation marker in the chat stream - only when there's
        // actually a prior conversation to attribute (skip on freshly-opened
        // sessions where the picker is just being set up).
        const hasPriorMessages = messageCount > 0
        if (hasPriorMessages && prevInstanceId !== nextInstanceId) {
          const instances = machineInstances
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
        if (chatMachine && chatMachine !== 'local') invalidateRemoteAuthCache(chatMachine)
      } finally {
        useChatWaitStore.getState().finish(sessionId)
        switchSpan.end()
      }
    },
    [opening, sessionId, storeSetInstanceId, instanceId, messageCount, appendMessage, agentType],
  )

  // ── Provider event listener (new SDK bridge) ──────────────────

  // Read ahead, so the first event already knows the setting.
  useEffect(() => void isAssistantStreamingEnabled(), [])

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
        streamingEnabled: assistantStreamingNow(),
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
      if (sessionId) await resolveFileDiff(sessionId, messageId, status, contentToWrite)
    },
    [sessionId],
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
    // The send reads this render's agent: wait for the sync from the session.
    if (!firstSendAgentReady(activeSessionType, agentType)) return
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
      useDraftStore.getState().restoreDraftPayloadIfEmpty(sessionId, firstSendDraft(parked))
      log.warn('first send from draft was not accepted', result.error)
    })
  }, [sessionId, activeSessionType, agentType])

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
        draft?: DraftPayload
      },
    ): Promise<ChatSendResult> => {
      if (!sessionId) return { accepted: false, error: 'This chat is no longer available.' }
      // Still opening or switching: hold the message as a queued row and send
      // it when the wait ends (services/held-sends).
      if (sendMustWait(opening !== undefined, useChatWaitStore.getState().waits[sessionId])) {
        holdSend(sessionId, { message, delivery, images, extras })
        return { accepted: true }
      }
      // This copy moved to another machine: the send takes the chat back here,
      // then goes to the live copy (services/chat-move.ts).
      const moved = moveFieldRef.current
      if (moved?.state === 'departed' && moved.movedTo) {
        holdSend(sessionId, { message, delivery, images, extras })
        const waits = useChatWaitStore.getState()
        void takeOverMovedChat(activeMachineIdRef.current, sessionId, moved.movedTo.label ?? 'the other machine', {
          beginWait: waits.begin,
          finishWait: waits.finish,
          failWait: waits.fail,
          moveHeld: moveHeldSends,
        }).then((back) => {
          if (back) window.dispatchEvent(new Event(CHAT_MOVE_CHANGED_EVENT))
        })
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
          for (const [i, img] of images.entries()) {
            let fitted: Awaited<ReturnType<typeof fitImageToBudget>>
            try {
              fitted = await fitImageToBudget(img.file, remaining, imageShare(remaining, images.length - i))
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
      const liveSession = useAgentStore.getState().sessions.find((s) => s.id === sessionId)
      const liveStatus = liveSession?.status
      const busy = liveStatus === 'running' || liveStatus === 'thinking'
      // A queued send is held by the backend until the turn ends, so it may pass.
      if (busy && !canSteer(agentType, liveSession?.canSteer) && delivery !== 'queue') {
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
            // The payload is the composer's own copy, not part of what is sent.
            extras: extras && { ...extras, draft: undefined },
          }),
        )
      if (handoff) handoff.markerId = `handoff_${origin}`

      // Text with attachment lines but no chips (typed back by hand, or a
      // restored older draft) still sends them as chips.
      const derived = extras?.displayBody === undefined ? attachmentDisplayBody(message) : null
      const displayBody = extras?.displayBody ?? derived?.displayBody
      const pillsMeta = extras?.pillsMeta ?? derived?.pillsMeta
      const turn = desktopPreparedTurns.prepare({
        version: 1,
        threadId: sessionId,
        origin,
        providerText: wireMessage,
        displayBody: handoffInjected ? (displayBody ?? message) : displayBody,
        pillsMeta: handoffInjected ? (pillsMeta ?? {}) : pillsMeta,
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
            const cwd = sessionForCwd?.worktreePath ?? projectPath ?? '.'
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
      messageCount,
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

  const contextPanelOpen = useLayoutStore((s) => focusedPanelOf(s, sessionId).open)
  const terminalShown = useLayoutStore((s) =>
    s.terminalDock === 'drawer'
      ? s.terminalDrawerOpen
      : contextPanelOpen && focusedPanelOf(s, sessionId).tab === 'terminal',
  )

  const {
    panelRef,
    searchOpen,
    findPrefill,
    focusStamp,
    chatFind,
    chatSearchMatchInfo,
    handleChatSearchQuery,
    handleChatSearchNext,
    handleChatSearchPrev,
    handleChatSearchClose,
  } = useChatSearch({ sessionId, opening: Boolean(opening), sessionIdOverride, workspace })
  const chatWidth = useElementWidth(panelRef)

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

  const remoteAuthNotice = useRemoteAuthNotice({
    sessionId,
    machineId: activeSession?.machineId,
    agentType,
    instanceId,
  })
  const signInNotice = useSignInNotice(sessionId, instanceId ?? defaultInstanceId(agentType), activeSession?.machineId)
  const switchNotice = useSwitchNotice({
    sessionId,
    opening: Boolean(opening),
    agentType,
    machineId: activeSession?.machineId,
    instanceId,
    disabled:
      !sessionId ||
      Boolean(hub.self && hub.parent) ||
      Boolean(wait?.pending) ||
      status === 'running' ||
      status === 'thinking',
    onUndo: (undo) => void undoSwitch(undo),
  })
  const notices: ComposerNotice[] = [...statusNotices]
  if (remoteAuthNotice) notices.push(remoteAuthNotice)
  if (signInNotice) notices.push(signInNotice)
  if (switchNotice) notices.push(switchNotice)
  if (sessionId && queuedSwitch)
    notices.push({
      id: 'queued-switch',
      priority: 45,
      text: `Switches to ${queuedSwitch.account} after this turn`,
      actions: [{ label: 'Undo', onClick: () => useQueuedSwitchStore.getState().cancel(sessionId) }],
    })
  if (offerCompaction && activeSession)
    notices.push({
      id: 'compaction',
      priority: 70,
      text: 'Resume with less context',
      actions: [
        {
          label: 'Compact',
          onClick: () => {
            void handleSend('/compact')
          },
        },
        { label: 'Keep', onClick: () => setCompactionKept(compactionKey) },
      ],
    })
  if (wait?.error)
    notices.push({
      id: 'open-error',
      priority: 25,
      text: wait.label,
      actions: [
        {
          label: 'Review draft',
          onClick: () => {
            if (sessionId) focusComposer(sessionId)
          },
        },
      ],
    })
  const composer = (
    <>
      <ChatInput
        sessionId={sessionId}
        notices={notices}
        turnBlocked={turnBlocked}
        actionTray={
          <SessionActionTray
            sessionId={sessionId}
            opening={Boolean(opening)}
            onApproval={handleApproval}
            onAnswerQuestion={handleAnswerQuestion}
          />
        }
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
                    ? runningPlaceholder(activeSession?.type, followUpDefault, activeSession?.canSteer)
                    : 'Message the agent...'
        }
        agentType={agentType}
        onAgentTypeChange={handleAgentTypeChange}
        instanceId={instanceForAgent(activeSession?.type, agentType, instanceId)}
        onInstanceChange={handleInstanceChange}
        canChangeAgent={
          // Allow switching agent unless a turn is actively running. We
          // tear down the old provider session on switch so the next send
          // cleanly spins up a fresh one under the new provider.
          // A child keeps the agent its hub chose.
          !(hub.self && hub.parent) && (!hasSession || (status !== 'running' && status !== 'thinking'))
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
              void endTerminals(sessionId)
              removeSession(sessionId)
            })
            .catch((err) => {
              log.warn(`archiveConversation failed for ${sessionId}`, err)
              showArchiveRefusal(err)
            })
        }}
        onShowSlashHelp={() => setSlashHelpOpen(true)}
        onMergeBack={() => setMergeBackFor(sessionId ?? null)}
        onCompact={() => {
          // Between turns: a mid-turn `/compact` is queued (the backend queues it either way).
          void handleSend('/compact', status === 'running' || status === 'thinking' ? 'queue' : undefined).then(
            (result) => {
              if (!result.accepted) log.warn('compact was not sent', result.error)
            },
          )
        }}
        leadingControl={landing?.composerLead}
      />
    </>
  )

  const detailsCwdPath = activeSession ? detailsCwd(activeSession, hub.self?.worktreePath, projectPath) : null
  const detailsProps = useMemo(
    () =>
      activeSession
        ? {
            sessionId: activeSession.id,
            machineId: activeSession.machineId,
            machineName: remoteMachineName,
            machineTransport: remoteMachine?.transportKind,
            cwd: detailsCwdPath,
            agentType: activeSession.type,
            instanceId: instanceId ?? defaultInstanceId(activeSession.type),
            contextUsage,
            forkParentTitle: activeSession.forkMetadata?.parentTitle,
            forkAnchorTimestamp: activeSession.forkMetadata?.anchor.timestamp,
          }
        : null,
    [
      activeSession?.id,
      activeSession?.machineId,
      remoteMachineName,
      remoteMachine?.transportKind,
      detailsCwdPath,
      activeSession?.type,
      instanceId,
      contextUsage,
      activeSession?.forkMetadata?.parentTitle,
      activeSession?.forkMetadata?.anchor.timestamp,
    ],
  )
  const summaryInline = detailsProps !== null && !landing && summaryPlacement(chatWidth, contextPanelOpen) === 'inline'

  return (
    <div
      ref={panelRef}
      data-chat-panel="true"
      data-workspace-chat={workspace || undefined}
      data-session-id={sessionId ?? undefined}
      className="relative flex h-full w-full flex-col bg-[var(--bg-primary)]"
    >
      {searchOpen && (
        <InPaneSearchBar
          key={findPrefill?.stamp ?? 'find'}
          initialValue={findPrefill?.query}
          focusStamp={focusStamp}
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
            // The linked-PR control hides itself when the header is too narrow for it (container query).
            className="chat-panel-header min-h-[32px] shrink-0 gap-[6px] border-b border-[var(--border)] bg-[var(--bg-secondary)] px-[16px] py-[7px] text-[12px]"
          >
            {/* Plain identity breadcrumb; only consequential state receives color. The project crumb, then the
                branch, leave a narrow header (both are text; the branch is also in Details). */}
            {hasSession ? (
              <div className="chat-identity" title={projectPath}>
                {identity.breadcrumb.slice(0, -1).map((part, index) => (
                  <span className="chat-identity-parent" key={`${part}-${index}`}>
                    {index === 0 && remoteMachine && (
                      <MachineIcon
                        kind={machineIconKind({ kind: 'remote', transportKind: remoteMachine.transportKind })}
                      />
                    )}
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
                    <ChatTitleText title={chatTitle} pending={activeSession?.titlePending} />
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
            {activeSession && detailsProps && (
              <>
                <LinkedPrControl sessionId={activeSession.id} />
                {!summaryInline && <ChatDetailsPopover {...detailsProps} />}
                <button
                  type="button"
                  className="chat-header-icon"
                  aria-label="Terminal"
                  aria-pressed={terminalShown}
                  title={`Terminal (${shortcutLabel('app.toggle-terminal')})`}
                  // Keeps focus in the terminals until they close, so it can go back to the composer.
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={toggleTerminals}
                >
                  <PanelBottomIcon />
                </button>
                {subagents.nodes.length > 0 && (
                  <HubHeaderButton sessionId={activeSession.id} running={runningSubagentCount(subagents.nodes)} />
                )}
                <button
                  type="button"
                  className="chat-header-icon"
                  aria-label="Context panel"
                  aria-pressed={contextPanelOpen}
                  title={`Context panel (${shortcutLabel('app.toggle-right-pane')})`}
                  onClick={() => useLayoutStore.getState().toggleContextPanel(activeSession.id)}
                >
                  <PanelRightIcon />
                </button>
              </>
            )}

            {hasSession && (status === 'error' || status === 'exited') && (
              <span className="text-[11px] text-[var(--text-error)]">{status}</span>
            )}
          </Toolbar>

          {hub.self && hub.parent && <ChildBanner parent={hub.parent} child={hub.self} />}
          {activeSession?.forkMetadata && (
            <ForkLineageBanner
              metadata={activeSession.forkMetadata}
              onSendBack={sessionId && !activeSession.draft ? () => setMergeBackFor(sessionId) : undefined}
            />
          )}

          {(moveField?.state === 'departed' || moveField?.state === 'departing') && (
            <MovedChatBanner move={moveField} />
          )}

          {sessionId && !activeSession?.draft && <PeerLinkBanner sessionId={sessionId} />}

          {/* Always mounted, only its text changes: a live region inserted already filled is often not announced. */}
          <span role="status" aria-live="polite" className="sr-only">
            {wait?.pending ? wait.label : ''}
          </span>
          <div className="flex min-h-0 flex-[1_1_0%]">
            {opening ? (
              <ChatSkeleton label="Loading conversation..." />
            ) : (
              <SessionMessageList
                sessionId={sessionId}
                visible={visible}
                busy={status === 'running' || status === 'thinking'}
                hasOlderHistory={Boolean(activeSession?.olderHistoryCursor)}
                agentType={activeSession?.type ?? agentType}
                find={chatFind}
                onApproval={handleApproval}
                onAnswerQuestion={handleAnswerQuestion}
                onPlanAction={handlePlanAction}
                onFileDiffResolve={handleFileDiffResolve}
              />
            )}
            {summaryInline && detailsProps && <ContextSummaryInline {...detailsProps} />}
          </div>

          {!movedAway && composer}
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

/** Opens the Context Panel on Hub; shown while the chat has handed off work. */
function HubHeaderButton({ sessionId, running }: { sessionId: string; running: number }) {
  const onHub = useLayoutStore((s) => {
    const panel = focusedPanelOf(s, sessionId)
    return panel.open && panel.tab === 'hub'
  })
  return (
    <button
      type="button"
      className="chat-header-icon gap-[3px]"
      style={running > 0 ? { width: 'auto', paddingInline: 4 } : undefined}
      aria-label={running > 0 ? `Hub, ${running} running` : 'Hub'}
      aria-pressed={onHub}
      title="Child chats and subagents"
      onClick={() => {
        const layout = useLayoutStore.getState()
        if (onHub) layout.closeContextPanel(sessionId)
        else layout.openContextTab('hub', sessionId)
      }}
    >
      <TreeIcon />
      {running > 0 && <span className="text-[11px] tabular-nums">{running}</span>}
    </button>
  )
}
