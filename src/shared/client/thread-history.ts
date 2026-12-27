import { visibleUserMessageText, type UserMessagePillsMeta } from '../provider-events'
import { pillBodyText } from '../pill-body-text'
import { splitSyntheticUserText } from '../synthetic-message'
import { systemRowView } from '../system-markers'
import { isAutoHubStartRow, parseApprovalResultMarker } from '../agent-approval-cards'
import { secretResultLine } from '../agent-secret-request'
import { parseMergeBackMarker } from '../merge-back'
import {
  applySwitchRows,
  isSwitchMarker,
  planSwitchRows,
  SWITCH_ROW_PREFIX,
  type SwitchEntry,
  type SwitchFold,
  type SwitchRowOptions,
} from '../switch-rows'
import { isQuietFileDiff } from '../file-diff-storage'
import type { ChatMessage } from '../types'
import type { FeedItem } from './feed-types'

type UserItem = Extract<FeedItem, { kind: 'user' }>

/**
 * A user message's bubble text. A display body with pill metadata keeps its
 * `[[pill:id]]` tokens and carries the metadata, so the bubble draws chips;
 * without metadata an unknown token is dropped. Null when nothing is shown.
 */
export function userBubbleBody(
  content: string,
  displayBody: string | undefined,
  pillsMeta: UserMessagePillsMeta | undefined,
): { text: string | null; pillsMeta?: UserMessagePillsMeta } {
  const visible = visibleUserMessageText(content, displayBody)
  if (visible === null || displayBody === undefined) return { text: visible }
  if (pillsMeta && Object.keys(pillsMeta).length > 0) return { text: visible, pillsMeta }
  return { text: pillBodyText(visible, pillsMeta) }
}

/**
 * Background-task notifications and interrupts ride the user role in a
 * provider transcript: they get their own rows, and only the typed remainder
 * stays a bubble. Drops an item left with neither text nor images.
 */
export function splitTranscriptUserItem(item: UserItem): FeedItem[] {
  const split = splitSyntheticUserText(item.text)
  const rows: FeedItem[] = (split?.parts ?? []).map((part, i) => ({
    kind: 'synthetic',
    id: `${item.id}-s${i}`,
    part,
    at: item.at,
  }))
  const text = split ? split.userText : item.text
  if (text.trim() || item.images?.length) rows.push({ ...item, text })
  return rows
}

/**
 * Caches written before synthetic rows existed hold history user rows
 * unsplit, and they render whenever a history load fails.
 * ponytail: the cache never recorded whether a row's text was typed, so every
 * history row (`h-` id) counts as transcript here; a typed one that starts
 * with a marker is misread until the next history load reseeds the feed.
 */
export function splitLegacyCachedItems(items: FeedItem[]): FeedItem[] {
  return items.flatMap((item) =>
    item.kind === 'user' && item.id.startsWith('h-') && !item.pillsMeta ? splitTranscriptUserItem(item) : [item],
  )
}

/** Map backend history into the same rows used by the live event reducer. */
export function historyToItems(messages: ChatMessage[]): FeedItem[] {
  const items: FeedItem[] = []
  for (const message of messages) {
    if (message.role === 'user') {
      const urls = (message.images ?? []).map((image) => image.url).filter(Boolean)
      const { text, pillsMeta } = userBubbleBody(message.content, message.displayBody, message.pillsMeta)
      // Context-only text is hidden, but images sent with it still show.
      if (text === null && urls.length === 0) continue
      const item: UserItem = {
        kind: 'user',
        id: `h-${message.id}`,
        text: text ?? '',
        at: message.timestamp,
        images: urls.length > 0 ? urls : undefined,
        ...(pillsMeta ? { pillsMeta } : {}),
      }
      // Only provider transcript text is classified. A typed displayBody that
      // starts with a marker such as "[Request interrupted by user]" is the
      // user's own words and stays a bubble.
      items.push(...(message.displayBody === undefined ? splitTranscriptUserItem(item) : [item]))
      continue
    }
    if (message.role === 'system') {
      if (!hidesSystemRow(message.content)) items.push(systemRowItem(message.id, message.content))
      continue
    }
    if (message.content.trim()) {
      items.push({
        kind: 'text',
        id: `h-${message.id}`,
        text: message.content,
        stream: 'assistant',
        done: true,
        ...(message.parentToolCallId ? { parentToolCallId: message.parentToolCallId } : {}),
      })
    }
    for (const tool of message.toolCalls ?? []) {
      items.push({
        kind: 'tool',
        id: `h-${message.id}-t-${tool.id}`,
        toolName: tool.name,
        input: tool.input,
        output: tool.output,
        ...(tool.preview ? { preview: true } : {}),
        state: 'done',
        ...(tool.parentToolCallId ? { parentToolCallId: tool.parentToolCallId } : {}),
        ...(tool.isError ? { isError: true } : {}),
      })
    }
    const diff = message.fileDiff
    if (diff && !isQuietFileDiff(diff)) {
      // Same id as the live row, so a reload and a live event coalesce.
      items.push({
        kind: 'fileEdit',
        id: `f-${diff.fileEditId}`,
        relPath: diff.relPath,
        changeKind: diff.changeKind,
        oldContent: diff.oldContent,
        newContent: diff.newContent,
        ...(diff.diffOmitted ? { diffOmitted: diff.diffOmitted } : {}),
      })
    }
  }
  return items
}

/**
 * A stored row the feed leaves out: the row an older build wrote after child
 * chats started without a card, which the `start_children` tool row already says.
 */
export function hidesSystemRow(content: string): boolean {
  const approval = parseApprovalResultMarker(content)
  return approval !== null && isAutoHubStartRow(approval)
}

/** A stored system row as a feed item; a live event for the same row uses the same id. */
export function systemRowItem(messageId: string, content: string): FeedItem {
  const id = `h-${messageId}`
  const mergeBack = parseMergeBackMarker(content)
  if (mergeBack) return { kind: 'mergeBack', id, messageId, row: mergeBack }
  const approval = parseApprovalResultMarker(content)
  const secret = approval && secretResultLine(approval)
  if (approval && secret)
    return { kind: 'secretLine', id, messageId, requestId: approval.requestId, name: secret.name, state: secret.kind }
  const view = systemRowView(content)
  if (view.kind === 'peer-undelivered') return { kind: 'undelivered', id, messageId, row: view.row }
  if (view.kind === 'usage-limit') return { kind: 'usageLimit', id, row: view.row }
  if (view.kind === 'error') return { kind: 'error', id, message: view.message }
  const text = view.body ? `${view.title}: ${view.body}` : view.title
  return isSwitchMarker(content) ? { kind: 'notice', id, text, switchMarker: content } : { kind: 'notice', id, text }
}

function switchEntry(item: FeedItem): SwitchEntry {
  if (item.kind === 'notice' && item.switchMarker) return { role: 'system', content: item.switchMarker }
  return { role: item.kind === 'user' ? 'user' : 'other', content: '' }
}

/** The feed with each agent or account switch shown as one row before the message sent after it. */
export function foldSwitchItems(items: FeedItem[], names: SwitchRowOptions = {}): FeedItem[] {
  return applySwitchRows(
    items,
    switchEntry,
    (item, content) => ({ kind: 'notice', id: item.id, text: content.slice(SWITCH_ROW_PREFIX.length).trim() }),
    names,
  )
}

/** The switch after the last sent message, which the composer hint names. */
export function pendingSwitch(items: FeedItem[], names: SwitchRowOptions = {}): SwitchFold | null {
  return planSwitchRows(items.map(switchEntry), names).pending
}

function historyItemIdentity(item: FeedItem): string {
  if (item.kind === 'text' && item.id.startsWith('h-')) return `m-${item.id.slice(2)}-${item.stream}`
  if (item.kind === 'tool' && item.id.startsWith('h-')) return `t-${item.id.slice(item.id.lastIndexOf('-t-') + 3)}`
  if (item.kind === 'user' && item.id.startsWith('h-remote_')) return item.id.slice(2)
  return item.id
}

/** A history response must retain rows that arrived while it was in flight. */
export function mergeHistoryItems(history: FeedItem[], live: FeedItem[]): FeedItem[] {
  // One row per identity: a repeated FlatList key shows a message twice.
  const result: FeedItem[] = []
  const indexes = new Map<string, number>()
  for (const item of history) {
    const identity = historyItemIdentity(item)
    if (indexes.has(identity)) continue
    indexes.set(identity, result.length)
    result.push(item)
  }
  for (const item of live) {
    const identity = historyItemIdentity(item)
    const index = indexes.get(identity)
    if (index === undefined) {
      indexes.set(identity, result.length)
      result.push(item)
    } else {
      const previous = result[index]
      result[index] =
        previous.kind === 'text' && item.kind === 'text' && previous.text.includes(item.text)
          ? { ...item, text: previous.text }
          : item
    }
  }
  return result
}
