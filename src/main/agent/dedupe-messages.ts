import type { ChatMessage, ToolCall } from '@shared/types'
import { isActivityRow } from '@shared/turn-activity'
import {
  STORED_TASK_NOTICE_PREFIX,
  TRANSCRIPT_NOTICE_SKEW_MS,
  slashCommandRecordText,
  taskNoticeKey,
  splitSyntheticUserText,
  type SyntheticUserPart,
} from '@shared/synthetic-message'

/**
 * Collapse the same message arriving from more than one source. `load-by-id`
 * unions one session id out of every provider profile dir, so the same message
 * legitimately arrives N times.
 *
 * Exported rather than inline in the handler because the bug lived in the seam
 * between the parser's id and this key: with synthesized ids it removed nothing
 * for its whole life, and inline it could not be tested.
 */
export interface DedupeResult {
  messages: ChatMessage[]
  removed: number
  /**
   * Duplicate ids whose content did NOT match. Should always be 0, since
   * profile copies are byte-prefixes; non-zero means "first wins" discarded a
   * differing version, so the caller says so instead of passing it over.
   */
  conflicts: number
}

export function dedupeMessagesById(messages: ChatMessage[]): DedupeResult {
  const kept = new Map<string, ChatMessage>()
  const out: ChatMessage[] = []
  let removed = 0
  let conflicts = 0

  for (const m of messages) {
    const first = kept.get(m.id)
    if (first === undefined) {
      kept.set(m.id, m)
      out.push(m)
      continue
    }
    removed++
    if (!sameContent(first, m)) conflicts++
  }

  return { messages: out, removed, conflicts }
}

export const LEGACY_ID_MATCH_WINDOW_MS = 60_000
/** How far the SQLite and transcript copies of one user message can disagree. */
const USER_COPY_SKEW_MS = 5_000

/**
 * Merge provider-owned history with Switchboard's SQLite mirror.
 *
 * Disk comes first because it can carry images and tool calls that the mirror
 * does not. SQLite is still unioned on every load, so a pruned prefix or an
 * out-of-band agent completion cannot disappear merely because one JSONL
 * fragment survived.
 */
export function mergeConversationMessages(
  diskMessages: ChatMessage[],
  mirroredMessages: ChatMessage[],
  mergedInto?: Map<string, string>,
): ChatMessage[] {
  // Stored task notices pair with a transcript line by task, not by text, and
  // must not open a turn below: the transcript's own line already does.
  const storedNotices = mirroredMessages.filter(isStoredTaskNotice)
  const databaseMessages = mirroredMessages.filter((message) => !isStoredTaskNotice(message))
  const disk = dedupeMessagesById(diskMessages).messages.map(cloneMessage)
  const diskIndexesById = new Map(disk.map((message, index) => [message.id, index]))
  const semanticCandidates = new Map<string, Array<{ index: number; timestamp: number }>>()
  disk.forEach((message, index) => {
    const key = semanticMessageKey(message)
    const candidates = semanticCandidates.get(key) ?? []
    candidates.push({ index, timestamp: message.timestamp })
    semanticCandidates.set(key, candidates)
  })
  for (const candidates of semanticCandidates.values()) {
    candidates.sort((a, b) => a.timestamp - b.timestamp)
  }
  const diskIndexesByToolId = new Map<string, number>()
  disk.forEach((message, index) => {
    for (const call of message.toolCalls ?? []) diskIndexesByToolId.set(call.id, index)
  })
  const candidateCursor = new Map<string, number>()
  const matchedDiskIndexes = new Set<number>()
  const databaseOnly: ChatMessage[] = []
  // SQLite too: a user line the transcript lost or hides must still end the
  // previous turn, or the range below would reach into it.
  const turnStarts = userTurnStarts([...disk, ...databaseMessages])
  let userCursor = 0

  for (const message of [...databaseMessages].sort((a, b) => a.timestamp - b.timestamp)) {
    while (userCursor < turnStarts.length && turnStarts[userCursor].timestamp <= message.timestamp) userCursor++
    // An assistant row belongs to the turn opened by the last user message
    // before it, and matches only inside that turn. Rows written before
    // 2026-09-24 carry the TURN END time, so an interim text can sit minutes
    // before its row; the 60s window alone would also let a turn claim the
    // previous or the next turn's equal reply when they are under 60s apart.
    const windowEnd = message.timestamp + LEGACY_ID_MATCH_WINDOW_MS
    let lowerBound = message.timestamp - LEGACY_ID_MATCH_WINDOW_MS
    let upperBound = windowEnd
    if (message.role === 'assistant') {
      const turnStart = userCursor > 0 ? turnStarts[userCursor - 1].turnStart : -Infinity
      if (userCursor > 0) lowerBound = turnStart
      // A later copy of this turn's own user message does not open a new turn.
      let next = userCursor
      while (next < turnStarts.length && turnStarts[next].turnStart === turnStart) next++
      if (next < turnStarts.length) upperBound = Math.min(windowEnd, turnStarts[next].turnStart)
    }
    const exactIndex = diskIndexesById.get(message.id)
    if (exactIndex !== undefined) {
      disk[exactIndex] = enrichDiskMessage(disk[exactIndex], message)
      matchedDiskIndexes.add(exactIndex)
      continue
    }
    if (isActivityRow(message)) {
      // Tool ids are unique, so they match exactly. Every such row has empty
      // content, which would otherwise pair any two of them inside the window.
      const diskIndex = sameToolCallsOnDisk(message, diskIndexesByToolId)
      if (diskIndex === undefined) {
        databaseOnly.push(message)
      } else {
        disk[diskIndex] = {
          ...disk[diskIndex],
          toolCalls: withToolOutputs(disk[diskIndex].toolCalls ?? [], message.toolCalls ?? []),
        }
        if (mergedInto && message.id !== disk[diskIndex].id) {
          mergedInto.set(message.id, disk[diskIndex].id)
        }
      }
      continue
    }
    const key = semanticMessageKey(message)
    const candidates = semanticCandidates.get(key) ?? []
    let cursor = candidateCursor.get(key) ?? 0
    while (
      cursor < candidates.length &&
      (matchedDiskIndexes.has(candidates[cursor].index) || candidates[cursor].timestamp < lowerBound)
    ) {
      cursor++
    }
    if (cursor < candidates.length && candidates[cursor].timestamp <= upperBound) {
      const diskIndex = candidates[cursor].index
      disk[diskIndex] = enrichDiskMessage(disk[diskIndex], message)
      matchedDiskIndexes.add(diskIndex)
      if (mergedInto && message.id !== disk[diskIndex].id) {
        mergedInto.set(message.id, disk[diskIndex].id)
      }
      candidateCursor.set(key, cursor + 1)
      continue
    }
    candidateCursor.set(key, cursor)
    databaseOnly.push(message)
  }

  return [...disk, ...databaseOnly, ...noticesMissingFromTranscript(storedNotices, disk, mergedInto)].sort(
    (a, b) => a.timestamp - b.timestamp,
  )
}

function isStoredTaskNotice(message: ChatMessage): boolean {
  return message.role === 'user' && message.id.startsWith(STORED_TASK_NOTICE_PREFIX)
}

type TaskNoticePart = Extract<SyntheticUserPart, { kind: 'task-notification' }>

function taskNoticePart(message: ChatMessage): TaskNoticePart | undefined {
  const part = splitSyntheticUserText(message.content)?.parts[0]
  return part?.kind === 'task-notification' ? part : undefined
}

/**
 * The stored notices no transcript line shows. One task can report many times
 * (a Monitor notices once per event, then once when its stream ends), so a
 * line pairs only with the same occurrence: equal task id, status and summary.
 * A line without a task id also has to fall inside the skew, the rule the live
 * reducers use. Closest pairs are taken first and each side pairs once, so of
 * two equal notices the line goes to the one it was written for; equal ones
 * inside the skew are one notice.
 */
function noticesMissingFromTranscript(
  stored: ChatMessage[],
  disk: ChatMessage[],
  mergedInto?: Map<string, string>,
): ChatMessage[] {
  if (stored.length === 0) return []
  // Lines indexed by key: a line with a task id pairs on the full key, one
  // without on the key with no task id (and only inside the skew). Comparing
  // every notice with every line was quadratic (1,146 x 1,500 in a real chat).
  const withTask = new Map<string, Array<{ index: number; at: number; diskId: string }>>()
  const withoutTask = new Map<string, Array<{ index: number; at: number; diskId: string }>>()
  let lineCount = 0
  for (const message of disk) {
    if (message.role !== 'user') continue
    for (const part of splitSyntheticUserText(message.content)?.parts ?? []) {
      if (part.kind !== 'task-notification') continue
      const byKey = part.taskId ? withTask : withoutTask
      const key = taskNoticeKey(part.taskId ? part : { ...part, taskId: undefined })
      const lines = byKey.get(key) ?? []
      lines.push({ index: lineCount++, at: message.timestamp, diskId: message.id })
      byKey.set(key, lines)
    }
  }
  const notices = collapseRepeatedNotices(stored)
  const pairs: Array<{ notice: number; line: number; diskId: string; distance: number }> = []
  notices.forEach((message, notice) => {
    const part = taskNoticePart(message)
    if (!part) return
    const tasked = (withTask.get(taskNoticeKey(part)) ?? []).map((line) => ({
      ...line,
      distance: Math.abs(line.at - message.timestamp),
    }))
    const untasked = (withoutTask.get(taskNoticeKey({ ...part, taskId: undefined })) ?? [])
      .map((line) => ({ ...line, distance: Math.abs(line.at - message.timestamp) }))
      .filter((line) => line.distance <= TRANSCRIPT_NOTICE_SKEW_MS)
    // Line order within a notice keeps equal distances resolved as before.
    for (const line of [...tasked, ...untasked].sort((a, b) => a.index - b.index)) {
      pairs.push({ notice, line: line.index, diskId: line.diskId, distance: line.distance })
    }
  })
  pairs.sort((a, b) => a.distance - b.distance)
  const shown = new Set<number>()
  const claimed = new Set<number>()
  for (const { notice, line, diskId } of pairs) {
    if (shown.has(notice) || claimed.has(line)) continue
    shown.add(notice)
    claimed.add(line)
    if (mergedInto && notices[notice].id !== diskId) {
      mergedInto.set(notices[notice].id, diskId)
    }
  }
  return notices.filter((_, notice) => !shown.has(notice))
}

/**
 * One notice per run of equal ones inside the skew, the earliest. The CLI can
 * queue the same notice several times in one millisecond and write one line,
 * and the live reducers already treat equal notices that close as one.
 */
function collapseRepeatedNotices(stored: ChatMessage[]): ChatMessage[] {
  // Sorted by time, so the latest kept notice per key is the closest one.
  const lastKept = new Map<string, number>()
  const kept: ChatMessage[] = []
  for (const message of [...stored].sort((a, b) => a.timestamp - b.timestamp)) {
    const part = taskNoticePart(message)
    const key = part && taskNoticeKey(part)
    const earlier = key === undefined ? undefined : lastKept.get(key)
    if (earlier !== undefined && message.timestamp - earlier <= TRANSCRIPT_NOTICE_SKEW_MS) continue
    if (key !== undefined) lastKept.set(key, message.timestamp)
    kept.push(message)
  }
  return kept
}

/** The disk message already holding every one of this row's tool calls. */
function sameToolCallsOnDisk(message: ChatMessage, diskIndexesByToolId: Map<string, number>): number | undefined {
  const calls = message.toolCalls ?? []
  if (calls.length === 0) return undefined
  const index = diskIndexesByToolId.get(calls[0].id)
  return calls.every((call) => diskIndexesByToolId.get(call.id) === index) ? index : undefined
}

/**
 * Claude's transcript keeps the tool_use and not its result, which the mirror
 * has, with the error flag and a subagent step's Agent call.
 */
function withToolOutputs(calls: ToolCall[], mirrored: ToolCall[]): ToolCall[] {
  const byId = new Map(mirrored.map((call) => [call.id, call]))
  return calls.map((call) => {
    const stored = byId.get(call.id)
    if (!stored) return call
    const output = call.output === undefined && stored.output !== undefined
    const isError = stored.isError && !call.isError
    const parent = stored.parentToolCallId && !call.parentToolCallId
    if (!output && !isError && !parent) return call
    return {
      ...call,
      ...(output ? { output: stored.output } : {}),
      ...(isError ? { isError: true as const } : {}),
      ...(parent ? { parentToolCallId: stored.parentToolCallId } : {}),
    }
  })
}

/**
 * Every user message's time, paired with the start of the turn it opens. The
 * SQLite and transcript copies of one user message are stamped apart, so a
 * copy that directly follows an equal one within the skew opens the same
 * turn, which starts at the earlier copy. Any other user message between the
 * two makes them separate turns.
 */
function userTurnStarts(messages: ChatMessage[]): Array<{ timestamp: number; turnStart: number }> {
  const users = messages.filter((message) => message.role === 'user').sort((a, b) => a.timestamp - b.timestamp)
  const entries: Array<{ timestamp: number; turnStart: number }> = []
  users.forEach((message, index) => {
    const previous = users[index - 1]
    const turnStart =
      previous && previous.content === message.content && message.timestamp - previous.timestamp <= USER_COPY_SKEW_MS
        ? entries[index - 1].turnStart
        : message.timestamp
    entries.push({ timestamp: message.timestamp, turnStart })
  })
  return entries
}

function cloneMessage(message: ChatMessage): ChatMessage {
  return {
    ...message,
    images: message.images?.map((image) => ({ ...image })),
  }
}

function enrichDiskMessage(disk: ChatMessage, database: ChatMessage): ChatMessage {
  const images = mergeImages(disk.images, database.images)
  return {
    ...disk,
    ...(images ? { images } : {}),
    ...(disk.displayBody === undefined && database.displayBody !== undefined
      ? { displayBody: database.displayBody }
      : {}),
    ...(disk.pillsMeta === undefined && database.pillsMeta !== undefined ? { pillsMeta: database.pillsMeta } : {}),
    // A transcript does not say how long the agent thought; the stored row does.
    ...(disk.reasoning && disk.reasoning.durationMs === undefined && database.reasoning?.durationMs !== undefined
      ? { reasoning: { durationMs: database.reasoning.durationMs } }
      : {}),
  }
}

function mergeImages(diskImages: ChatMessage['images'], databaseImages: ChatMessage['images']): ChatMessage['images'] {
  if (!diskImages?.length) return databaseImages?.map((image) => ({ ...image }))
  if (!databaseImages?.length) return diskImages

  const merged = diskImages.map((image) => ({ ...image }))
  const indexesByUrl = new Map(merged.map((image, index) => [image.url, index]))
  for (const databaseImage of databaseImages) {
    const index = indexesByUrl.get(databaseImage.url)
    if (index === undefined) {
      indexesByUrl.set(databaseImage.url, merged.length)
      merged.push({ ...databaseImage })
      continue
    }
    merged[index] = {
      ...databaseImage,
      ...merged[index],
      mimeType: merged[index].mimeType ?? databaseImage.mimeType,
      name: merged[index].name ?? databaseImage.name,
    }
  }
  return merged
}

function semanticMessageKey(message: ChatMessage): string {
  // A transcript's slash-command record pairs with the `/name args` Switchboard stored.
  const content =
    message.role === 'user' ? (slashCommandRecordText(message.content) ?? message.content) : message.content
  // Thinking pairs only with thinking: its text can equal a reply's.
  return JSON.stringify([message.role, content, message.reasoning !== undefined])
}

/** Fields that decide whether two copies of one id are the same message. */
function sameContent(a: ChatMessage, b: ChatMessage): boolean {
  return (
    a.role === b.role &&
    a.content === b.content &&
    a.timestamp === b.timestamp &&
    (a.toolCalls?.length ?? 0) === (b.toolCalls?.length ?? 0)
  )
}
