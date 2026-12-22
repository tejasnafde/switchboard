import { useLayoutStore } from '../../stores/layout-store'
import { chatFileDiffRows, diffTotals } from '../../services/context-diff'
import { timelineMessages } from '../../services/composer-notices'
import { chatMessagesCommitted, chatMessagesUnmounted } from '../../services/perf-chat-open'
import {
  Fragment,
  memo,
  useRef,
  useEffect,
  useCallback,
  useLayoutEffect,
  useMemo,
  useReducer,
  useState,
  type ReactNode,
} from 'react'
import { flushSync } from 'react-dom'
import type { HostWriteResponse } from '@shared/agent-host-writes'
import { agentLabel, agentShortLabel, type AgentType, type ChatMessage } from '@shared/types'
import { isDigestOnly } from '@shared/agent-digest'
import { applySwitchRows } from '@shared/switch-rows'
import { switchEntry } from './switch-hint'
import { useMachineAccounts } from '../../stores/provider-instance-store'
import { MessageBubble } from './MessageBubble'
import { HtmlFileCard } from './HtmlFileCard'
import { htmlFilesWritten } from '../../services/html-preview-open'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useAgentStore } from '../../stores/agent-store'
import { useSkillStore } from '../../stores/skill-store'
import { useShowFileDiffCards } from '../../services/effective-settings'
import {
  changedFilesLabel,
  findCollapsedFilesGroupKey,
  isFilesGroupExpanded,
  projectTurnPresentation,
} from './turn-presentation'
import { isSyntheticOnlyMessage } from './SyntheticUserRow'
import { drawsOwnTimelineRow, isHiddenSystemRow } from './timeline-rows'
import { SubagentRow } from './SubagentRow'
import { WorkGroup } from './WorkLog'
import { groupChatSubagents, subagentCallsOf } from './subagent-messages'
import { PREFETCH_OLDER_POINTER_SHARE, shouldLoadOlder, turnIndexHolding } from '../../services/history-window'
import {
  forgetHistoryView,
  loadOlderHistory,
  reportHistoryView,
  trimHistoryToBudget,
} from '../../services/history-loader'
import { keepViewOnRowResize } from '../../services/row-resize-scroll'
import { messageSearchTerms } from '@shared/message-search'
import { isQuietFileDiff } from '@shared/file-diff-storage'
import { cn } from '../../lib/utils'
import { useRenderCount } from '../../services/render-counter'
import {
  estimateTurnHeight,
  getCachedTurnHeight,
  setCachedTurnHeight,
  stabilizeTurnGroups,
} from '../../services/turn-height-cache'

const NO_MESSAGES: readonly ChatMessage[] = []

/** True when two versions of one message differ only in their text, so its place in the timeline is unchanged. */
export function onlyContentChanged(before: ChatMessage, after: ChatMessage): boolean {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]) as Set<keyof ChatMessage>
  for (const key of keys) if (key !== 'content' && before[key] !== after[key]) return false
  return true
}

interface MessageListProps {
  messages: ChatMessage[]
  sessionId?: string | null
  visible?: boolean
  /** A turn is running, so rows can still grow on their own. */
  busy?: boolean
  /** Older history exists past the loaded window; it loads near the top. */
  hasOlderHistory?: boolean
  agentType?: AgentType
  // Promise-returning so the cards downstream can re-enable themselves when
  // the underlying IPC rejects.
  onApproval?: (
    requestId: string,
    decision: 'approve' | 'deny',
    note?: string,
    response?: HostWriteResponse,
  ) => void | Promise<void>
  onAnswerQuestion?: (requestId: string, answers: string[][]) => void | Promise<void>
  onPlanAction?: (planId: string, action: 'implement' | 'iterate') => void
  onFileDiffResolve?: (
    messageId: string,
    status: 'accepted' | 'rejected' | 'partial',
    contentToWrite: string | null,
  ) => void | Promise<void>
}

interface MeasuredTurnProps extends TurnContentProps {
  index: number
  start: number
  measureElement: (node: HTMLDivElement | null) => void
}

const MeasuredTurn = memo(function MeasuredTurn({ index, start, measureElement, ...contentProps }: MeasuredTurnProps) {
  useRenderCount('MeasuredTurn')
  const { group } = contentProps
  const rowRef = useRef<HTMLDivElement>(null)
  const previousGroupRef = useRef<ChatMessage[] | null>(null)
  const setRowRef = useCallback(
    (node: HTMLDivElement | null) => {
      rowRef.current = node
      measureElement(node)
    },
    [measureElement],
  )

  // ResizeObserver is the long-lived safety net, but a React commit already
  // knows this same-key turn may have changed height. Structural sharing keeps
  // `group` identity stable for unchanged turns, so only the mutated turn runs
  // a synchronous re-measure.
  useLayoutEffect(() => {
    const previous = previousGroupRef.current
    previousGroupRef.current = group
    if (previous === group) return
    const changed =
      !previous ||
      previous.length !== group.length ||
      group.some((message, messageIndex) => message !== previous[messageIndex])
    if (changed && rowRef.current) measureElement(rowRef.current)
  }, [group, measureElement])

  return (
    <div
      ref={setRowRef}
      data-index={index}
      data-virtual-turn
      className="absolute top-0 left-0 w-full mb-[4px]"
      style={{ transform: `translateY(${start}px)`, contain: 'layout style' }}
    >
      {/* A readable measure: prose does not stretch across a wide window. */}
      <div className="mx-auto w-full max-w-[820px]">
        <TurnContent {...contentProps} />
      </div>
    </div>
  )
})

interface TurnContentProps {
  group: ChatMessage[]
  sessionId?: string | null
  agentType: AgentType
  liveTurn: boolean
  followUpMessageId?: string
  knownSkillNames?: Set<string>
  showFileDiffCards: boolean
  expandedFileGroups: ReadonlySet<string>
  onExpandFileGroup: (groupKey: string) => void
  stepsByAgent?: ReadonlyMap<string, ChatMessage[]>
  completionsByAgent?: ReadonlyMap<string, ChatMessage[]>
  queuedMessageIds?: ReadonlySet<string>
  onApproval?: MessageListProps['onApproval']
  onAnswerQuestion?: MessageListProps['onAnswerQuestion']
  onPlanAction?: MessageListProps['onPlanAction']
  onFileDiffResolve?: MessageListProps['onFileDiffResolve']
}

const TurnContent = memo(function TurnContent({
  group,
  sessionId,
  agentType,
  liveTurn,
  followUpMessageId,
  knownSkillNames,
  showFileDiffCards,
  expandedFileGroups,
  onExpandFileGroup,
  stepsByAgent,
  completionsByAgent,
  queuedMessageIds,
  onApproval,
  onAnswerQuestion,
  onPlanAction,
  onFileDiffResolve,
}: TurnContentProps) {
  useRenderCount('TurnContent')
  const role = group[0].role
  const isUser = role === 'user'
  const isSystem = role === 'system'
  const timestamp = group[group.length - 1].timestamp
  const prevPresentationRef = useRef<ReturnType<typeof projectTurnPresentation>>([])
  const presentation = useMemo(() => {
    const next = projectTurnPresentation(group)
    const prev = prevPresentationRef.current
    if (prev.length > 0 && next.length > 0) {
      const prevGroups = new Map<string, ChatMessage[]>()
      for (const item of prev) {
        if (item.kind === 'activity' || item.kind === 'files') {
          const key = `${item.kind}:${item.messages[0]?.id ?? ''}`
          prevGroups.set(key, item.messages)
        }
      }
      for (const item of next) {
        if (item.kind === 'activity' || item.kind === 'files') {
          const old = prevGroups.get(`${item.kind}:${item.messages[0]?.id ?? ''}`)
          if (old && old.length === item.messages.length && item.messages.every((m, idx) => m === old[idx])) {
            item.messages = old
          }
        }
      }
    }
    prevPresentationRef.current = next
    return next
  }, [group])
  const workGroups = useMemo(() => presentation.filter((item) => item.kind === 'activity'), [presentation])
  const turnDurationMs = useMemo(
    () =>
      group.reduce<number | undefined>(
        (duration, message) => (typeof message.turnDurationMs === 'number' ? message.turnDurationMs : duration),
        undefined,
      ),
    [group],
  )
  // "Worked for" sits on the work line when the turn used tools, else under the reply.
  const hasActivity = workGroups.some((item) => item.kind === 'activity' && item.toolCount > 0)

  const renderMessage = (msg: ChatMessage, hideTurnDuration = hasActivity) => (
    <MessageBubble
      key={msg.id}
      message={msg}
      sessionId={sessionId ?? undefined}
      knownSkillNames={knownSkillNames}
      onApproval={onApproval}
      onAnswerQuestion={onAnswerQuestion}
      onPlanAction={onPlanAction}
      onFileDiffResolve={onFileDiffResolve}
      hideTurnDuration={hideTurnDuration}
      liveTurn={liveTurn}
      showFollowUps={msg.id === followUpMessageId}
      isQueued={isUser && Boolean(queuedMessageIds?.has(msg.id))}
    />
  )

  // A written .html file gets a preview card after the work that wrote it.
  const renderHtmlFileCards = (messages: ChatMessage[]) =>
    sessionId
      ? htmlFilesWritten(messages).map((path) => (
          <div key={`html:${path}`} className="px-[16px]">
            <HtmlFileCard path={path} sessionId={sessionId} />
          </div>
        ))
      : null

  return (
    <>
      {/* Turn role label: the agent's name over its replies. A user bubble
          speaks for itself, and Switchboard's own rows (dividers, alerts)
          carry no "System" header. */}
      {!isUser && !(isSystem && group.every(drawsOwnTimelineRow)) && (
        <div
          className={cn(
            'pt-[4px] px-[16px] pb-0 text-[11px] [font-weight:500]',
            isSystem ? 'text-[var(--text-warning)]' : 'text-[var(--text-muted)]',
            isUser ? 'text-right' : 'text-left',
          )}
        >
          {roleLabel(role, agentType)}
        </div>
      )}

      {/* Preserve message objects and handlers while lowering the
          default prominence of implementation detail. */}
      {presentation.map((item) => {
        if (item.kind === 'message')
          return (
            <Fragment key={item.message.id}>
              {renderMessage(item.message)}
              {renderHtmlFileCards([item.message])}
            </Fragment>
          )
        if (item.kind === 'subagents') {
          return subagentCallsOf(item.message).map((call) => (
            <SubagentRow
              key={call.id}
              call={call}
              startedAt={item.message.timestamp}
              steps={stepsByAgent?.get(call.id) ?? NO_MESSAGES}
              completions={completionsByAgent?.get(call.id) ?? NO_MESSAGES}
              sessionId={sessionId ?? undefined}
            />
          ))
        }
        if (item.kind === 'activity') {
          return (
            <Fragment key={item.messages[0].id}>
              <WorkGroup
                messages={item.messages}
                live={liveTurn && item === presentation.at(-1)}
                turnDurationMs={workGroups.length === 1 ? turnDurationMs : undefined}
                sessionId={sessionId ?? undefined}
              />
              {renderHtmlFileCards(item.messages)}
            </Fragment>
          )
        }
        const groupKey = item.messages[0].id
        const expanded = isFilesGroupExpanded(showFileDiffCards, expandedFileGroups, groupKey)
        return (
          <section className="turn-files" key={groupKey}>
            {expanded ? (
              <>
                <header tabIndex={-1} data-files-group-header={groupKey}>
                  {changedFilesLabel(item.messages.length)}
                </header>
                {item.messages.map((message) => renderMessage(message))}
              </>
            ) : (
              <div className="turn-files-summary">
                <button type="button" className="turn-files-toggle" onClick={() => onExpandFileGroup(groupKey)}>
                  {changedFilesLabel(item.messages.length)}
                </button>
                {sessionId && <ViewDiffLink messages={item.messages} sessionId={sessionId} />}
              </div>
            )}
            {renderHtmlFileCards(item.messages)}
          </section>
        )
      })}

      {/* Turn timestamp */}
      <div
        className={cn(
          'turn-timestamp py-0 px-[16px] text-[10px] text-[var(--text-muted)] opacity-50',
          isUser ? 'text-right' : 'text-left',
        )}
      >
        {new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
      </div>
    </>
  )
})

/**
 * Groups consecutive same-role messages into "turns".
 * A turn is a sequence of messages with the same role between role changes.
 * Each turn renders under a single role label (You/Claude/System) with a
 * shared timestamp.
 *
 * Exported for unit testing - the filter inside has regressed silently
 * (e.g. forgot to keep messages with only a `question` or `plan` attachment).
 */
/** The reply that shows follow-up suggestions: the newest assistant message, unless the user has written since. */
export function followUpTarget(messages: ChatMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role === 'user') return undefined
    if (m.role === 'assistant' && m.content) return m.id
  }
  return undefined
}

export function groupIntoTurns(messages: ChatMessage[]): ChatMessage[][] {
  const groups: ChatMessage[][] = []
  let currentGroup: ChatMessage[] = []
  let currentRole: string | null = null

  for (const msg of messages) {
    // A turn that ends on a digest-only message keeps its "Worked for" on
    // the agent message before it.
    if (
      msg.content &&
      isDigestOnly(msg.content) &&
      msg.turnDurationMs !== undefined &&
      currentRole === msg.role &&
      currentGroup.length > 0
    ) {
      currentGroup[currentGroup.length - 1] = { ...currentGroup.at(-1)!, turnDurationMs: msg.turnDurationMs }
    }
    // Skip truly empty messages - but keep ones with any kind of attachment
    // A message holding only <agent_digest> tags counts as empty: the bubble
    // strips them and would show nothing but its action row.
    // (toolCalls / approval / question / plan / fileDiff / images / denial).
    // Missing any of these would hide the corresponding custom UI
    // (QuestionCard, PlanCard, FileDiffCard, DenialPill, etc).
    if (
      (!msg.content || isDigestOnly(msg.content)) &&
      !msg.reasoning &&
      !msg.toolCalls?.length &&
      !msg.approval &&
      !msg.question &&
      !msg.plan &&
      !msg.todos?.items.length &&
      (!msg.fileDiff || isQuietFileDiff(msg.fileDiff)) &&
      !msg.images?.length &&
      !msg.denial
    )
      continue
    if (isHiddenSystemRow(msg)) continue

    // A background notice (a task finished, command output) that arrives while
    // the agent works stays in its turn instead of splitting it as a user row.
    if (currentRole === 'assistant' && isSyntheticOnlyMessage(msg)) {
      currentGroup.push(msg)
      continue
    }

    if (msg.role !== currentRole) {
      if (currentGroup.length > 0) groups.push(currentGroup)
      currentGroup = [msg]
      currentRole = msg.role
    } else {
      currentGroup.push(msg)
    }
  }
  if (currentGroup.length > 0) groups.push(currentGroup)

  return groups
}

/**
 * Where a search hit on a hidden switch marker scrolls to: the next message
 * still shown (its folded row, or the message after switches that cancelled
 * out), else the last one shown.
 */
export function hiddenMessageTargets(messages: ChatMessage[], shown: ChatMessage[]): Map<string, string> {
  const targets = new Map<string, string>()
  if (shown.length === messages.length) return targets
  const shownIds = new Set(shown.map((m) => m.id))
  let next = shown.length > 0 ? shown[shown.length - 1].id : null
  for (let i = messages.length - 1; i >= 0; i--) {
    const id = messages[i].id
    if (shownIds.has(id)) next = id
    else if (next) targets.set(id, next)
  }
  return targets
}

/** `messages` with each switch fold shown as one row (see shared/switch-rows). */
export function foldSwitchRows(
  messages: ChatMessage[],
  currentAgent: string,
  instances: ReadonlyArray<{ id: string; displayName: string }>,
): ChatMessage[] {
  return applySwitchRows(messages, switchEntry, (m, content) => ({ ...m, content }), {
    currentAgent,
    resolveAccount: (id) => instances.find((i) => i.id === id)?.displayName,
  })
}

export function roleLabel(role: ChatMessage['role'], agentType: AgentType = 'claude-code'): string {
  if (role === 'user') return 'You'
  if (role === 'system') return 'System'
  return agentShortLabel(agentType)
}

/**
 * Virtualized message list.
 *
 * Uses @tanstack/react-virtual with dynamic row-height measurement so each
 * turn only mounts its DOM when scrolled into view. Keeps the existing
 * scroll-lock behavior (don't auto-scroll-to-bottom if the user has
 * scrolled up), and still snaps to the latest turn on new messages.
 *
 * Grouping into turns happens first, then each turn is a virtual row. This
 * matches the pre-virtualized layout exactly; tests for `groupIntoTurns`
 * still pass since the grouping is the same.
 */
export const MessageList = memo(function MessageList({
  messages,
  sessionId,
  visible = true,
  busy = false,
  hasOlderHistory = false,
  agentType = 'claude-code',
  onApproval,
  onAnswerQuestion,
  onPlanAction,
  onFileDiffResolve,
}: MessageListProps) {
  useRenderCount('MessageList')
  useLayoutEffect(() => {
    if (sessionId) chatMessagesCommitted(sessionId, messages, visible)
  })
  useLayoutEffect(
    () => () => {
      if (sessionId) chatMessagesUnmounted(sessionId)
    },
    [sessionId],
  )

  const containerRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const busyRef = useRef(busy)
  busyRef.current = busy
  const isScrollLockedRef = useRef(false)
  const programmaticScrollRef = useRef(false)
  const prevSessionIdRef = useRef<string | null | undefined>(sessionId)

  // A subagent's rows render inside its agent's row, so they never open a turn.
  const queuedTurns = useAgentStore((s) => s.sessions.find((session) => session.id === sessionId)?.queuedTurns)
  // Account names come from the machine the chat runs on.
  const machineId = useAgentStore((s) => s.sessions.find((x) => x.id === sessionId)?.machineId)
  const instances = useMachineAccounts(machineId, (a) => a.instances)

  // Fast-path streaming updates: when only the last assistant message's body
  // grew (same prefix, same id/role, already visible in the last turn), patch
  // only that tail entry in O(1) instead of re-running 4 full-history passes
  // (timelineMessages, groupChatSubagents, foldSwitchRows, groupIntoTurns).
  const derivedCacheRef = useRef<{
    messages: ChatMessage[]
    queuedTurns: typeof queuedTurns
    agentType: AgentType
    instances: typeof instances
    subagents: ReturnType<typeof groupChatSubagents>
    shown: ChatMessage[]
    hiddenTargets: Map<string, string>
    turns: ChatMessage[][]
  } | null>(null)

  const { subagents, shown, hiddenTargets, turns } = useMemo(() => {
    const prev = derivedCacheRef.current
    if (
      prev &&
      prev.queuedTurns === queuedTurns &&
      prev.agentType === agentType &&
      prev.instances === instances &&
      prev.messages.length === messages.length &&
      messages.length > 0 &&
      prev.turns.length > 0
    ) {
      const lastIdx = messages.length - 1
      const prevLast = prev.messages[lastIdx]
      const nextLast = messages[lastIdx]
      let onlyLastChanged =
        prevLast !== nextLast &&
        nextLast.role === 'assistant' &&
        !nextLast.parentToolCallId &&
        onlyContentChanged(prevLast, nextLast) &&
        Boolean(prevLast.content) &&
        !isDigestOnly(prevLast.content) &&
        Boolean(nextLast.content) &&
        !isDigestOnly(nextLast.content) &&
        prev.turns[prev.turns.length - 1]?.at(-1) === prevLast &&
        prev.shown.at(-1) === prevLast
      if (onlyLastChanged) {
        for (let i = 0; i < lastIdx; i++) {
          if (prev.messages[i] !== messages[i]) {
            onlyLastChanged = false
            break
          }
        }
      }
      if (onlyLastChanged) {
        const nextShown = prev.shown.slice()
        nextShown[nextShown.length - 1] = nextLast
        const nextTurns = prev.turns.slice()
        const lastTurn = nextTurns[nextTurns.length - 1].slice()
        lastTurn[lastTurn.length - 1] = nextLast
        nextTurns[nextTurns.length - 1] = lastTurn
        const next = {
          messages,
          queuedTurns,
          agentType,
          instances,
          subagents: prev.subagents,
          shown: nextShown,
          hiddenTargets: prev.hiddenTargets,
          turns: nextTurns,
        }
        derivedCacheRef.current = next
        return next
      }
    }

    const nextSubagents = groupChatSubagents(timelineMessages(messages, queuedTurns))
    // One switch stores up to three marker rows; the timeline shows one.
    const nextShown = foldSwitchRows(nextSubagents.topLevel, agentLabel(agentType), instances)
    const nextHiddenTargets = hiddenMessageTargets(nextSubagents.topLevel, nextShown)
    const nextTurns = stabilizeTurnGroups(prev?.turns ?? [], groupIntoTurns(nextShown))
    const next = {
      messages,
      queuedTurns,
      agentType,
      instances,
      subagents: nextSubagents,
      shown: nextShown,
      hiddenTargets: nextHiddenTargets,
      turns: nextTurns,
    }
    derivedCacheRef.current = next
    return next
  }, [messages, queuedTurns, agentType, instances])
  const followUpMessageId = busy ? undefined : followUpTarget(shown)
  const turnsRef = useRef(turns)
  turnsRef.current = turns
  const turnsLengthRef = useRef(turns.length)
  turnsLengthRef.current = turns.length

  const showFileDiffCards = useShowFileDiffCards(sessionId)
  const showFileDiffCardsRef = useRef(showFileDiffCards)
  showFileDiffCardsRef.current = showFileDiffCards
  const containerWidthRef = useRef(820)
  // Per-turn override: expanding one collapsed "Changed N files" group only
  // affects that group, keyed by its first message id (stable across
  // re-renders since presentation re-derives from the same message objects).
  const [expandedFileGroups, setExpandedFileGroups] = useState<Set<string>>(new Set())
  // Set right before expanding a group from the collapsed toggle button, so
  // the effect below can move focus to the header once the button (which a
  // keyboard user may have focused) unmounts.
  const focusFilesHeaderKeyRef = useRef<string | null>(null)
  const handleExpandFileGroup = useCallback((groupKey: string) => {
    focusFilesHeaderKeyRef.current = groupKey
    setExpandedFileGroups((prev) => new Set(prev).add(groupKey))
  }, [])
  const queuedMessageIds = useMemo(() => {
    if (!queuedTurns) return undefined
    const keys = Object.keys(queuedTurns)
    return keys.length > 0 ? new Set(keys) : undefined
  }, [queuedTurns])

  // Skill-name set for the current session - passed to each bubble so
  // leading-`/cmd` chips only render for commands that actually exist.
  // Falls back to undefined when the session hasn't published yet, in
  // which case MessageBubble suppresses chip rendering rather than
  // showing false positives.
  const knownSkillNames = useSkillStore((s) => (sessionId ? s.namesBySession[sessionId] : undefined))

  // A measured row above the view moves the scroll at once, but the virtualizer
  // re-renders the rows' positions in a later task: one frame painted the
  // content shifted by the size correction (the jump and flicker when
  // scrolling up). Re-render before that frame instead, coalesced to one flush
  // per microtask tick so a cascade of measurements cannot hit React #185.
  const [, rerender] = useReducer((n: number) => n + 1, 0)
  const scrollCorrectedRef = useRef(false)
  const flushPendingRef = useRef(false)
  const estimateTurnSize = useCallback((index: number) => {
    const group = turnsRef.current[index]
    if (!group || group.length === 0) return 120
    const width = containerWidthRef.current || containerRef.current?.clientWidth || 820
    if (width > 0) containerWidthRef.current = width
    const key = group[0].id
    const showDiffs = showFileDiffCardsRef.current
    return getCachedTurnHeight(key, width, group, showDiffs) ?? estimateTurnHeight(group, width, showDiffs)
  }, [])
  const measureTurnElement = useCallback(
    (element: Element, entry: ResizeObserverEntry | undefined, instance: { scrollElement: HTMLDivElement | null }) => {
      const size = entry?.borderBoxSize?.[0]
        ? Math.round(entry.borderBoxSize[0].blockSize)
        : (element as HTMLElement).offsetHeight
      const idx = Number(element.getAttribute('data-index'))
      const group = Number.isInteger(idx) ? turnsRef.current[idx] : undefined
      const key = group?.[0]?.id
      if (key && size > 0) {
        const width = containerWidthRef.current || instance.scrollElement?.clientWidth || 820
        if (width > 0) containerWidthRef.current = width
        setCachedTurnHeight(key, width, group, showFileDiffCardsRef.current, size)
      }
      return size
    },
    [],
  )
  const virtualizer = useVirtualizer({
    count: turns.length,
    onChange: (_instance, sync) => {
      if (sync || !scrollCorrectedRef.current) return
      scrollCorrectedRef.current = false
      if (flushPendingRef.current) return
      flushPendingRef.current = true
      // A microtask: still before paint, and outside the commit a ref
      // measurement may run in, where flushSync is not allowed.
      queueMicrotask(() => {
        flushPendingRef.current = false
        flushSync(rerender)
      })
    },
    getScrollElement: () => containerRef.current,
    estimateSize: estimateTurnSize,
    measureElement: measureTurnElement,
    // The list's vertical padding lives here, not in CSS, so an end-aligned
    // scroll lands on the real bottom. With CSS padding the virtualizer
    // stopped 17 px short and clipped the last row.
    paddingStart: 8,
    paddingEnd: 8,
    scrollPaddingEnd: 8,
    overscan: 4,
    // Track by first message id in a group so streaming updates to the
    // LAST turn don't invalidate earlier virtualized rows' measurements.
    getItemKey: (index) => turns[index]?.[0]?.id ?? index,
  })

  // A row above the view changed size: move the scroll by the same amount so
  // the view stays put. Done here rather than by the virtualizer, whose own
  // correction adds to the offset of its last scroll event and so undoes a
  // scroll position set since (the anchor restore below).
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, delta, instance) => {
    const container = instance.scrollElement
    if (!container || !keepViewOnRowResize(container, contentRef.current, item.start, delta)) return false
    instance.scrollOffset = container.scrollTop
    if (viewAnchorRef.current && item.index < viewAnchorRef.current.index) {
      viewAnchorRef.current = { ...viewAnchorRef.current, start: viewAnchorRef.current.start + delta }
    }
    // When the very last turn grows while following the bottom, no turns sit
    // below it whose translateY shifted, so skip the redundant flushSync pass.
    if (item.index < turnsLengthRef.current - 1) {
      scrollCorrectedRef.current = true
    }
    return false
  }
  // keepViewOnRowResize writes room for a growth to the DOM, and React skips the
  // style when the total equals the one it last rendered: put the real total back.
  useLayoutEffect(() => {
    if (contentRef.current) contentRef.current.style.height = `${virtualizer.getTotalSize()}px`
  })

  // The first row in view, so rows added above it (an older history window)
  // do not move what the user is reading.
  const viewAnchorRef = useRef<{ messageId: string; index: number; start: number } | null>(null)
  const hasOlderRef = useRef(hasOlderHistory)
  hasOlderRef.current = hasOlderHistory
  const loadingOlderRef = useRef(false)
  const intentSpentAtRef = useRef<number | undefined>(undefined)

  const maybeLoadOlder = useCallback(
    (intent = false) => {
      const container = containerRef.current
      if (!container || !sessionId || programmaticScrollRef.current) return
      const first = virtualizer.getVirtualItems().find((item) => item.end > container.scrollTop)
      if (
        !shouldLoadOlder({
          scrollTop: container.scrollTop,
          firstVisibleTurn: first?.index ?? null,
          turnCount: turnsLengthRef.current,
          hasOlder: hasOlderRef.current,
          loading: loadingOlderRef.current,
          intent,
          intentSpentAt: intentSpentAtRef.current,
        })
      )
        return
      if (intent) intentSpentAtRef.current = turnsLengthRef.current
      loadingOlderRef.current = true
      void loadOlderHistory(sessionId).finally(() => {
        loadingOlderRef.current = false
      })
    },
    [sessionId, virtualizer],
  )

  // What this list shows, for the memory trim: it never drops a rendered row
  // (overscan included) and waits while the list is scrolled up.
  const viewTokenRef = useRef(Symbol('history-view'))
  const reportView = useCallback(() => {
    if (!sessionId) return
    const first = virtualizer.getVirtualItems()[0]
    reportHistoryView(sessionId, viewTokenRef.current, {
      firstMessageId: first ? (turnsRef.current[first.index]?.[0]?.id ?? null) : null,
      following: !isScrollLockedRef.current,
    })
  }, [sessionId, virtualizer])
  useEffect(() => {
    if (!sessionId) return
    const token = viewTokenRef.current
    reportView()
    return () => forgetHistoryView(sessionId, token)
  }, [sessionId, reportView])

  const handleScroll = useCallback(() => {
    const container = containerRef.current
    if (!container) return
    const first = virtualizer.getVirtualItems().find((item) => item.end > container.scrollTop)
    const firstId = first ? turnsRef.current[first.index]?.[0]?.id : undefined
    viewAnchorRef.current = first && firstId ? { messageId: firstId, index: first.index, start: first.start } : null
    maybeLoadOlder()
    const wasLocked = isScrollLockedRef.current
    const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight
    if (programmaticScrollRef.current) {
      if (distanceFromBottom <= 50) isScrollLockedRef.current = false
    } else {
      isScrollLockedRef.current = distanceFromBottom > 50
    }
    reportView()
    // Back at the bottom: run the trim an older window or a scroll up deferred.
    if (wasLocked && !isScrollLockedRef.current && sessionId) trimHistoryToBudget(sessionId)
  }, [maybeLoadOlder, reportView, sessionId, virtualizer])

  // New rows arrived (an append or an older window): trim to the memory budget.
  const trimLengthRef = useRef({ sessionId, length: messages.length })
  useEffect(() => {
    const last = trimLengthRef.current
    trimLengthRef.current = { sessionId, length: messages.length }
    if (!sessionId || last.sessionId !== sessionId || messages.length <= last.length) return
    reportView()
    trimHistoryToBudget(sessionId)
  }, [messages.length, sessionId, reportView])

  // Rows were added above the one in view: put it back where it was. While
  // following the bottom there is nothing to keep; the follow logic owns it.
  const firstTurnIdRef = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    const container = containerRef.current
    const anchor = viewAnchorRef.current
    const previousFirst = firstTurnIdRef.current
    firstTurnIdRef.current = turns[0]?.[0]?.id
    if (!container) return
    // A memory trim dropped the oldest rows while following: the browser
    // clamped the scroll to the new bottom, so render the rows there before paint.
    if (
      !isScrollLockedRef.current &&
      previousFirst !== undefined &&
      previousFirst !== firstTurnIdRef.current &&
      turnIndexHolding(turns, previousFirst) < 0
    ) {
      virtualizer.scrollOffset = container.scrollTop
      rerender()
    }
    if (anchor && isScrollLockedRef.current) {
      const index = turnIndexHolding(turns, anchor.messageId)
      const start = index >= 0 ? virtualizer.measurementsCache[index]?.start : undefined
      if (index !== anchor.index && start !== undefined) {
        // Shift scrollTop by the anchor's start delta rather than resetting to
        // an earlier scrollTop so a scroll step that arrived right before the
        // prepend commit is preserved with 0 px drift.
        container.scrollTop += start - anchor.start
        viewAnchorRef.current = { ...anchor, index, start }
        // This render laid out the rows around the old offset, which now
        // hold other turns: one frame showed an empty view. Render the rows
        // around the anchor before that frame (an update from a layout
        // effect commits before paint).
        virtualizer.scrollOffset = container.scrollTop
        rerender()
      }
    }
    // A window shorter than the pane cannot be scrolled to its top.
    // Guard with hasOlderHistory + totalSize so streaming commits in a long
    // chat never read scrollHeight right after setting content.style.height
    // (which forces a full synchronous layout every frame).
    if (
      visible &&
      hasOlderRef.current &&
      !loadingOlderRef.current &&
      virtualizer.getTotalSize() <= 5000 &&
      container.clientHeight > 0 &&
      container.scrollHeight <= container.clientHeight
    ) {
      maybeLoadOlder()
    }
  }, [turns, visible, virtualizer, maybeLoadOlder])

  const beginProgrammaticFollow = useCallback(() => {
    programmaticScrollRef.current = true
  }, [])

  const finishProgrammaticFollow = useCallback(() => {
    const container = containerRef.current
    if (container) {
      const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight
      if (distanceFromBottom <= 50) isScrollLockedRef.current = false
    }
    programmaticScrollRef.current = false
  }, [])

  const measureMountedTurns = useCallback(() => {
    containerRef.current
      ?.querySelectorAll<HTMLDivElement>('[data-virtual-turn]')
      .forEach((row) => virtualizer.measureElement(row))
  }, [virtualizer])

  const scrollToLatestIfFollowing = useCallback(() => {
    const turnCount = turnsLengthRef.current
    if (isScrollLockedRef.current || turnCount === 0) return
    const pending = useAgentStore.getState().pendingScrollToMessage
    if (pending && pending.sessionId === sessionId) return
    virtualizer.scrollToIndex(turnCount - 1, { align: 'end', behavior: 'auto' })
  }, [sessionId, virtualizer])

  // Session changes and tab reveals are explicit inputs. ResizeObserver can
  // coalesce a fast display:none → flex cycle and never report the zero-size
  // state, so visibility cannot be inferred reliably from geometry alone.
  useEffect(() => {
    const sessionChanged = prevSessionIdRef.current !== sessionId
    if (sessionChanged) {
      prevSessionIdRef.current = sessionId
      const pending = useAgentStore.getState().pendingScrollToMessage
      const hasPendingForThis = pending && pending.sessionId === sessionId
      isScrollLockedRef.current = !!hasPendingForThis
      if (hasPendingForThis) return
    }
    if (!visible || turnsLengthRef.current === 0) return
    beginProgrammaticFollow()
    virtualizer.measure()
    let secondFrame = 0
    let finalFrame = 0
    const firstFrame = requestAnimationFrame(() => {
      measureMountedTurns()
      secondFrame = requestAnimationFrame(() => {
        measureMountedTurns()
        scrollToLatestIfFollowing()
        finalFrame = requestAnimationFrame(finishProgrammaticFollow)
      })
    })
    return () => {
      cancelAnimationFrame(firstFrame)
      cancelAnimationFrame(secondFrame)
      cancelAnimationFrame(finalFrame)
      finishProgrammaticFollow()
    }
  }, [
    sessionId,
    visible,
    beginProgrammaticFollow,
    finishProgrammaticFollow,
    measureMountedTurns,
    scrollToLatestIfFollowing,
    virtualizer,
  ])

  // A tab, board, or pane can reveal this list by changing an ancestor from
  // display:none without changing sessionId. TanStack observes the new
  // viewport size, but it cannot infer that hidden follow-scroll attempts were
  // no-ops. Rebuild measurements and restore the bottom anchor on reveal.
  useEffect(() => {
    const container = containerRef.current
    if (!visible || !container || typeof ResizeObserver === 'undefined') return
    let wasVisible = container.clientWidth > 0 && container.clientHeight > 0
    let firstFrame = 0
    let secondFrame = 0
    const observer = new ResizeObserver((entries) => {
      const box = entries[0]?.contentRect
      if (box && box.width > 0) containerWidthRef.current = box.width
      const visible = !!box && box.width > 0 && box.height > 0
      if (visible && !wasVisible) {
        // Clearing is intentionally separated from DOM measurement by a
        // frame. Measuring immediately after `measure()` compares against
        // the old measurement array and can leave the new size map empty,
        // making every row fall back to the 120px estimate.
        beginProgrammaticFollow()
        virtualizer.measure()
        firstFrame = requestAnimationFrame(() => {
          measureMountedTurns()
          secondFrame = requestAnimationFrame(() => {
            measureMountedTurns()
            scrollToLatestIfFollowing()
            requestAnimationFrame(finishProgrammaticFollow)
          })
        })
      }
      wasVisible = visible
    })
    observer.observe(container)
    return () => {
      observer.disconnect()
      cancelAnimationFrame(firstFrame)
      cancelAnimationFrame(secondFrame)
      finishProgrammaticFollow()
    }
  }, [
    sessionId,
    visible,
    turns.length > 0,
    beginProgrammaticFollow,
    finishProgrammaticFollow,
    measureMountedTurns,
    scrollToLatestIfFollowing,
    virtualizer,
  ])

  // Auto-scroll-to-bottom on new messages (only if user hasn't scrolled up).
  // Same guard as above: if a pending search-jump is in flight for this
  // session, don't auto-scroll-bottom and race its centered scroll.
  useEffect(() => {
    if (isScrollLockedRef.current || turns.length === 0) return
    const pending = useAgentStore.getState().pendingScrollToMessage
    if (pending && pending.sessionId === sessionId) return
    // The first pass mounts the target buffer and measures it; the second uses
    // those sizes to place and anchor the final row. Keep both jumps instant:
    // smooth scrolling suppresses measurements outside its target buffer.
    beginProgrammaticFollow()
    let secondFrame = 0
    let finalFrame = 0
    const firstFrame = requestAnimationFrame(() => {
      measureMountedTurns()
      scrollToLatestIfFollowing()
      secondFrame = requestAnimationFrame(() => {
        measureMountedTurns()
        scrollToLatestIfFollowing()
        finalFrame = requestAnimationFrame(finishProgrammaticFollow)
      })
    })
    return () => {
      cancelAnimationFrame(firstFrame)
      cancelAnimationFrame(secondFrame)
      cancelAnimationFrame(finalFrame)
      finishProgrammaticFollow()
    }
  }, [
    messages.length,
    beginProgrammaticFollow,
    finishProgrammaticFollow,
    measureMountedTurns,
    scrollToLatestIfFollowing,
    sessionId,
    turns.length,
  ])

  // The effect above follows new messages only. While a turn runs, a row can
  // grow after it was measured (a queued message's footer, streamed text, an
  // approval card) without the message count changing, so follow that too or
  // the list stops short of the new bottom. Not while idle: then growth is
  // the user expanding a section, which must stay where they clicked.
  useEffect(() => {
    const content = contentRef.current
    if (!content || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (busyRef.current) scrollToLatestIfFollowing()
    })
    observer.observe(content)
    return () => observer.disconnect()
  }, [turns.length > 0, scrollToLatestIfFollowing])

  // Honor "scroll to message" requests (from SearchModal). Finds the turn
  // containing the target message, jumps the virtualizer there, then
  // briefly highlights the bubble. Clears the request so re-clicks work.
  const pendingScroll = useAgentStore((s) => s.pendingScrollToMessage)
  const clearScroll = useAgentStore((s) => s.clearScrollToMessage)
  useEffect(() => {
    if (!pendingScroll) return
    if (pendingScroll.sessionId !== sessionId) return
    // Identify the target message either by id (search results) or by
    // timestamp (bookmarks - they don't store ids).
    const targetId = pendingScroll.messageId && (hiddenTargets.get(pendingScroll.messageId) ?? pendingScroll.messageId)
    const matches = (m: { id: string; timestamp: number }): boolean => {
      if (targetId) return m.id === targetId
      if (pendingScroll.messageTimestamp != null) return m.timestamp === pendingScroll.messageTimestamp
      return false
    }
    const turnIdx = turns.findIndex((group) => group.some(matches))
    if (turnIdx === -1) {
      // Message hasn't loaded into the session yet - may still be mid-load.
      // Leave the pending request; the next render after setMessages will
      // re-run this effect and find it.
      return
    }
    // The target message may be inside a collapsed "Changed N files" group,
    // in which case its bubble never mounts and the querySelector below
    // would find nothing. Expand that group first and wait for the next
    // render (triggered by expandedFileGroups changing) to actually scroll -
    // don't clear the pending request yet, or this effect never gets to
    // finish the jump.
    const collapsedGroupKey = findCollapsedFilesGroupKey(turns[turnIdx], matches, showFileDiffCards, expandedFileGroups)
    if (collapsedGroupKey) {
      setExpandedFileGroups((prev) => new Set(prev).add(collapsedGroupKey))
      return
    }
    // Disable scroll-lock so the virtualizer's scrollToIndex isn't competing
    // with our auto-scroll-to-bottom effect.
    isScrollLockedRef.current = true
    // Two-pass scroll: the first scrollToIndex mounts the target row; row
    // mount triggers measurement; the SECOND scrollToIndex on the next
    // frame uses the now-correct measurements so the row is actually
    // centered (not just "somewhere in the viewport").
    const query = pendingScroll.query
    const targetMessageId = turns[turnIdx].find(matches)?.id ?? pendingScroll.messageId ?? ''
    requestAnimationFrame(() => {
      virtualizer.scrollToIndex(turnIdx, { align: 'center' })
      requestAnimationFrame(() => {
        virtualizer.scrollToIndex(turnIdx, { align: 'center' })
        // Highlight pulse once the row is mounted by the virtualizer.
        setTimeout(() => {
          // Clean up any prior in-chat search marks (across all bubbles in
          // this list). Only the active match should look like the active
          // match.
          clearSearchMarks(containerRef.current)
          const el = containerRef.current?.querySelector<HTMLElement>(
            `[data-message-id="${CSS.escape(targetMessageId)}"]`,
          )
          if (el) {
            if (query && query.trim()) {
              // Wrap the matched substring with <mark> instead of flashing
              // the whole bubble - much easier to spot the actual match.
              const wrapped = wrapSearchMatches(el, query)
              if (wrapped) {
                // Center the active mark so the user sees the phrase, not
                // just the bubble.
                wrapped.scrollIntoView({ block: 'center', behavior: 'auto' })
              } else {
                // No text-node match (rare - substring may be in markdown
                // syntax that React already split). Fall back to bubble
                // pulse.
                flashMessage(el)
              }
            } else {
              // Cross-chat ⌘⇧F (no query passed) keeps the old pulse.
              flashMessage(el)
            }
          }
        }, 80)
      })
    })
    clearScroll()
  }, [pendingScroll, sessionId, turns.length, showFileDiffCards, expandedFileGroups, hiddenTargets])

  // Expanding a collapsed "Changed N files" button removes it from the DOM,
  // which drops keyboard focus if it was the focused element. Land focus on
  // the now-expanded group's header instead of losing it silently.
  useEffect(() => {
    const groupKey = focusFilesHeaderKeyRef.current
    if (!groupKey) return
    focusFilesHeaderKeyRef.current = null
    containerRef.current?.querySelector<HTMLElement>(`[data-files-group-header="${groupKey}"]`)?.focus()
  }, [expandedFileGroups])

  if (turns.length === 0) {
    return (
      <div className="flex-1 flex items-center justify-center text-[var(--text-muted)] text-[14px] p-[20px] text-center">
        <div>
          <div className="mb-[12px] opacity-40">
            <svg
              width="32"
              height="32"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
            </svg>
          </div>
          <div>Start a conversation with your agent</div>
        </div>
      </div>
    )
  }

  const virtualItems = virtualizer.getVirtualItems()
  const totalSize = virtualizer.getTotalSize()

  return (
    <div
      ref={containerRef}
      data-message-list-scroll
      onScroll={handleScroll}
      onWheel={() => {
        programmaticScrollRef.current = false
      }}
      onPointerDown={() => {
        programmaticScrollRef.current = false
      }}
      onPointerMove={(event) => {
        if (!hasOlderRef.current || loadingOlderRef.current || intentSpentAtRef.current === turnsLengthRef.current)
          return
        const rect = event.currentTarget.getBoundingClientRect()
        if (event.clientY - rect.top < rect.height * PREFETCH_OLDER_POINTER_SHARE) maybeLoadOlder(true)
      }}
      onFocus={() => maybeLoadOlder(true)}
      // NOTE: deliberately NOT using `contain: strict` - it creates a new
      // containing block for `position: fixed` descendants, which breaks
      // the MessageBubble image lightbox (clips to the scroll container
      // instead of covering the viewport). The virtualizer alone provides
      // enough perf without CSS containment.
      className="min-w-0 flex-1 overflow-y-auto"
    >
      <div ref={contentRef} className="relative w-full" style={{ height: `${totalSize}px` }}>
        {virtualItems.map((vi) => {
          const group = turns[vi.index]
          // The newest turn's work is live while the agent runs.
          const liveTurn = Boolean(busy) && vi.index === turns.length - 1
          const turnFollowUpId =
            followUpMessageId && group.some((m) => m.id === followUpMessageId) ? followUpMessageId : undefined
          const hasSubagents =
            (subagents.stepsByAgent.size > 0 || subagents.completionsByAgent.size > 0) &&
            group.some((m) => subagentCallsOf(m).length > 0)
          const turnQueuedIds =
            queuedMessageIds && group[0].role === 'user' && group.some((m) => queuedMessageIds.has(m.id))
              ? queuedMessageIds
              : undefined

          return (
            <MeasuredTurn
              key={vi.key}
              index={vi.index}
              start={vi.start}
              group={group}
              measureElement={virtualizer.measureElement}
              sessionId={sessionId}
              agentType={agentType}
              liveTurn={liveTurn}
              followUpMessageId={turnFollowUpId}
              knownSkillNames={knownSkillNames}
              showFileDiffCards={showFileDiffCards}
              expandedFileGroups={expandedFileGroups}
              onExpandFileGroup={handleExpandFileGroup}
              stepsByAgent={hasSubagents ? subagents.stepsByAgent : undefined}
              completionsByAgent={hasSubagents ? subagents.completionsByAgent : undefined}
              queuedMessageIds={turnQueuedIds}
              onApproval={onApproval}
              onAnswerQuestion={onAnswerQuestion}
              onPlanAction={onPlanAction}
              onFileDiffResolve={onFileDiffResolve}
            />
          )
        })}
      </div>
    </div>
  )
})

/** The changed-files row's "+N -M View diff": opens the chat's Diff tab in the Context Panel. */
function ViewDiffLink({ messages, sessionId }: { messages: ChatMessage[]; sessionId: string }) {
  const totals = useMemo(() => diffTotals(chatFileDiffRows(messages)), [messages])
  return (
    <button
      type="button"
      className="turn-files-diff-link"
      onClick={() => useLayoutStore.getState().openContextTab('diff', sessionId)}
    >
      <span className="text-[var(--text-success)]">+{totals.added}</span>
      <span className="text-[var(--text-error)]">-{totals.removed}</span>
      <span>View diff</span>
    </button>
  )
}

// ─── In-chat search highlight helpers ──────────────────────────────
// Walk the message bubble's text nodes and wrap the first occurrence
// of `query` (case-insensitive) with <mark class="sb-search-mark active">.
// A message can match on its words alone (`textMatchesSearch`), so when the
// query as typed is not in the text, the first of its words that is gets
// the mark. Returns the wrapping <mark> so the caller can scroll it into view.
//
// We deliberately wrap only the FIRST match per bubble - the in-pane
// search bar steps through one match at a time (each step scrolls to
// a different message), so wrapping every occurrence would be visually
// noisy and steal focus from the active one.
/** The jump-to-message pulse; a steady tint instead of the fade under reduced motion. */
const MESSAGE_FLASH_CLASSES = [
  'rounded-[var(--radius)]',
  'animate-[search-highlight-pulse_1s_ease-out]',
  'motion-reduce:animate-none',
  'motion-reduce:bg-[var(--accent-subtle)]',
]
const MESSAGE_FLASH_MS = 1000

function flashMessage(el: HTMLElement): void {
  el.classList.add(...MESSAGE_FLASH_CLASSES)
  setTimeout(() => el.classList.remove(...MESSAGE_FLASH_CLASSES), MESSAGE_FLASH_MS)
}

function wrapSearchMatches(bubble: HTMLElement, query: string): HTMLElement | null {
  const q = query.trim()
  if (!q) return null
  const needles = [q, ...messageSearchTerms(q)]
  for (const needle of needles) {
    const mark = wrapFirstOccurrence(bubble, needle)
    if (mark) return mark
  }
  return null
}

function wrapFirstOccurrence(bubble: HTMLElement, needle: string): HTMLElement | null {
  // Use a TreeWalker rooted at the bubble. Skip <script>, <style>, and
  // anything inside an existing mark (don't double-wrap on consecutive
  // searches before clearSearchMarks runs).
  const walker = document.createTreeWalker(bubble, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement
      if (!parent) return NodeFilter.FILTER_REJECT
      const tag = parent.tagName
      if (tag === 'SCRIPT' || tag === 'STYLE') return NodeFilter.FILTER_REJECT
      if (parent.closest('mark.sb-search-mark')) return NodeFilter.FILTER_REJECT
      return NodeFilter.FILTER_ACCEPT
    },
  })
  const lower = needle.toLowerCase()
  let textNode: Text | null = null
  let idx = -1
  while ((textNode = walker.nextNode() as Text | null)) {
    const value = textNode.nodeValue ?? ''
    idx = value.toLowerCase().indexOf(lower)
    if (idx >= 0) break
  }
  if (!textNode || idx < 0) return null
  const before = textNode.nodeValue!.slice(0, idx)
  const match = textNode.nodeValue!.slice(idx, idx + needle.length)
  const after = textNode.nodeValue!.slice(idx + needle.length)
  const mark = document.createElement('mark')
  mark.className = 'sb-search-mark active'
  mark.textContent = match
  const parent = textNode.parentNode!
  if (before) parent.insertBefore(document.createTextNode(before), textNode)
  parent.insertBefore(mark, textNode)
  if (after) parent.insertBefore(document.createTextNode(after), textNode)
  parent.removeChild(textNode)
  return mark
}

function clearSearchMarks(root: HTMLElement | null): void {
  if (!root) root = document.body
  const marks = root.querySelectorAll('mark.sb-search-mark')
  marks.forEach((m) => {
    const parent = m.parentNode
    if (!parent) return
    while (m.firstChild) parent.insertBefore(m.firstChild, m)
    parent.removeChild(m)
    parent.normalize()
  })
}
