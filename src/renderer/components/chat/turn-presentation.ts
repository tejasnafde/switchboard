import type { ChatMessage, ToolCall } from '@shared/types'
import { isDigestOnly } from '@shared/agent-digest'
import { isReasoningMessage, thoughtLabel } from '@shared/reasoning'
import { stepDurationLabel, workSummary } from '@shared/work-log'
import { deviceSummary, deviceToolOf } from './device-steps'
import { subagentCallsOf } from './subagent-messages'
import { isSyntheticOnlyMessage } from './SyntheticUserRow'

export type TurnPresentationItem =
  | { kind: 'message'; message: ChatMessage }
  /** A run of the agent's work: thinking rows and tool-only rows, one work-log group. */
  | { kind: 'activity'; messages: ChatMessage[]; toolCount: number }
  | { kind: 'files'; messages: ChatMessage[] }
  /** A row of Agent/Task calls: one agent row each, never inside "Used N tools". */
  | { kind: 'subagents'; message: ChatMessage }

export function changedFilesLabel(fileCount: number): string {
  return `Changed ${fileCount} ${fileCount === 1 ? 'file' : 'files'}`
}

/** A changed-files group renders expanded when the user opted in globally,
 *  or expanded just this turn's group via the collapsed toggle button. */
export function isFilesGroupExpanded(
  showFileDiffCards: boolean,
  expandedGroups: ReadonlySet<string>,
  groupKey: string,
): boolean {
  return showFileDiffCards || expandedGroups.has(groupKey)
}

/** If `isTarget` matches a message inside a collapsed changed-files group of
 *  this turn, returns that group's key so the caller can expand it before
 *  scrolling to the message. Returns null when there's no match, or the
 *  matching group is already expanded. */
export function findCollapsedFilesGroupKey(
  messages: ChatMessage[],
  isTarget: (message: ChatMessage) => boolean,
  showFileDiffCards: boolean,
  expandedGroups: ReadonlySet<string>,
): string | null {
  for (const item of projectTurnPresentation(messages)) {
    if (item.kind !== 'files' || !item.messages.some(isTarget)) continue
    const groupKey = item.messages[0].id
    return isFilesGroupExpanded(showFileDiffCards, expandedGroups, groupKey) ? null : groupKey
  }
  return null
}

export interface WorkGroupView {
  /** "Read 2 files, ran 1 command", or "Thought for 6s" / "Thinking" for thinking alone. */
  summary: string
  /** Failed steps no retry fixed. */
  failed: number
  /** "14 passed on retry", shown in place of a failure a retry fixed. */
  retried?: string
  /** The group's measured span ("41s"), else the turn's for its only group, else empty. */
  durationLabel: string
  thoughtOnly: boolean
  /** The group is the work happening now. */
  live: boolean
}

/** Start and end of each step that was timed: thinking rows and tool calls. */
function measuredSpan(messages: ChatMessage[]): number | undefined {
  let start = Infinity
  let end = -Infinity
  for (const message of messages) {
    if (message.reasoning?.durationMs !== undefined) {
      start = Math.min(start, message.timestamp)
      end = Math.max(end, message.timestamp + message.reasoning.durationMs)
    }
    for (const call of message.toolCalls ?? []) {
      if (call.startedAt === undefined || call.durationMs === undefined) continue
      start = Math.min(start, call.startedAt)
      end = Math.max(end, call.startedAt + call.durationMs)
    }
  }
  return end >= start ? end - start : undefined
}

/** Device steps read as one use of the device, after whatever else the group did. */
function withDevice(
  text: string,
  calls: ToolCall[],
  opts: { live: boolean; deviceNames?: ReadonlyMap<string, string> },
): string {
  const device = deviceSummary(calls, opts.live, opts.deviceNames)
  if (!device) return text
  const others = calls.filter((c) => !deviceToolOf(c))
  if (others.length === 0) return device
  if (opts.live) return deviceToolOf(calls[calls.length - 1]) ? device : text
  return `${workSummary(others).text}, ${device[0].toLowerCase()}${device.slice(1)}`
}

/**
 * What a work group's collapsed line says. `turnDurationMs` is passed only
 * for a turn's sole work group, whose span it then is when nothing was timed
 * (a transcript records no step times).
 */
export function workGroupView(
  messages: ChatMessage[],
  opts: { live: boolean; turnDurationMs?: number; deviceNames?: ReadonlyMap<string, string> },
): WorkGroupView {
  const thoughts = messages.filter(isReasoningMessage)
  const calls = messages.flatMap((message) => message.toolCalls ?? [])
  const thoughtOnly = calls.length === 0 && thoughts.length > 0
  const span = measuredSpan(messages) ?? opts.turnDurationMs
  if (thoughtOnly) {
    const open = thoughts.some((m) => m.reasoning?.durationMs === undefined)
    const thought = thoughts.reduce<number | undefined>(
      (sum, m) => (m.reasoning?.durationMs === undefined ? sum : (sum ?? 0) + m.reasoning.durationMs),
      undefined,
    )
    return {
      summary: opts.live && open ? 'Thinking' : thoughtLabel(open ? undefined : thought),
      failed: 0,
      durationLabel: '',
      thoughtOnly,
      live: opts.live,
    }
  }
  const { text, failed, retried } = workSummary(calls)
  return {
    summary: withDevice(text, calls, opts),
    failed,
    retried,
    durationLabel: stepDurationLabel(span),
    thoughtOnly,
    live: opts.live,
  }
}

function isToolOnly(message: ChatMessage): boolean {
  return (
    !!message.toolCalls?.length &&
    (!message.content || isDigestOnly(message.content)) &&
    !message.images?.length &&
    !message.approval &&
    !message.plan &&
    !message.todos?.items.length &&
    !message.question &&
    !message.fileDiff &&
    !message.denial
  )
}

function itemKind(message: ChatMessage): TurnPresentationItem['kind'] {
  if (isReasoningMessage(message)) return 'activity'
  if (isToolOnly(message) && subagentCallsOf(message).length > 0) return 'subagents'
  if (isToolOnly(message)) return 'activity'
  if (message.fileDiff && (!message.content || isDigestOnly(message.content))) return 'files'
  return 'message'
}

export function projectTurnPresentation(messages: ChatMessage[]): TurnPresentationItem[] {
  const items: TurnPresentationItem[] = []

  for (const message of messages) {
    const kind = itemKind(message)
    const previous = items.at(-1)

    // A background notice between tool calls is one more line of that work.
    if (previous?.kind === 'activity' && isSyntheticOnlyMessage(message)) {
      previous.messages.push(message)
    } else if (kind === 'activity' && previous?.kind === 'activity') {
      previous.messages.push(message)
      previous.toolCount += message.toolCalls?.length ?? 0
    } else if (kind === 'files' && previous?.kind === 'files') {
      previous.messages.push(message)
    } else if (kind === 'activity') {
      items.push({ kind, messages: [message], toolCount: message.toolCalls?.length ?? 0 })
    } else if (kind === 'files') {
      items.push({ kind, messages: [message] })
    } else {
      items.push({ kind, message })
    }
  }

  return items
}
