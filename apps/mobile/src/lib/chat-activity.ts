/**
 * What a chat needs from the user, and the chat list grouped by it: Needs you
 * (an open approval, question or plan, or an error), Working, then Done
 * recently. The same rules as the desktop sidebar's Recents
 * (`renderer/components/sidebar/recent-groups.ts`) and native Android's
 * `BrowseConversationGroups`. Open cards come from the backend's record
 * (`provider:get-pending-requests` plus live events), never the transcript.
 */
import type { PendingBlockingEvent } from '@shared/pending-requests'
import type { ProviderSessionStatus } from '@shared/provider-events'
import { limitListing, type LimitMark } from '@shared/limit-resume'

export type ChatActivity = 'approval' | 'input' | 'plan' | 'failed' | 'waiting' | 'working' | null
export type ChatGroupKey = 'needs-you' | 'working' | 'waiting' | 'done'

export const CHAT_GROUP_LABELS: Record<ChatGroupKey, string> = {
  'needs-you': 'Needs you',
  working: 'Working',
  waiting: 'Waiting for reset',
  done: 'Done recently',
}

/**
 * An error outranks an approval, an approval a question, a question a plan.
 * A usage limit (`limitListing`): an armed resume waits for the reset, and a
 * limit with no resume leaves Needs you once the chat was opened.
 */
export function chatActivity(
  thread:
    | { status?: ProviderSessionStatus; pendingRequests?: readonly PendingBlockingEvent[]; limit?: LimitMark }
    | undefined,
): ChatActivity {
  const pending = thread?.pendingRequests ?? []
  const listing = limitListing(thread?.limit)
  if (thread?.status === 'error' && listing === 'normal') return 'failed'
  if (pending.some((e) => e.type === 'request.opened')) return 'approval'
  if (pending.some((e) => e.type === 'question.asked')) return 'input'
  if (pending.some((e) => e.type === 'plan.proposed')) return 'plan'
  // 'connecting' is also what a chat restored from disk shows, so it is not work.
  if (thread?.status === 'running') return 'working'
  if (listing === 'waiting') return 'waiting'
  if (listing === 'needs_you') return 'failed'
  return null
}

export function chatGroupKey(activity: ChatActivity): ChatGroupKey {
  if (activity === 'working' || activity === 'waiting') return activity
  return activity === null ? 'done' : 'needs-you'
}

export interface ChatGroup<T> {
  key: ChatGroupKey
  label: string
  items: T[]
}

/**
 * Split an already sorted list into its groups, keeping the order inside each
 * and dropping empty ones. A list where nothing needs you or works returns []
 * and stays one plain list: a lone "Done recently" header says nothing.
 */
export function groupChats<T>(items: readonly T[], keyOf: (item: T, index: number) => ChatGroupKey): ChatGroup<T>[] {
  const byKey: Record<ChatGroupKey, T[]> = { 'needs-you': [], working: [], waiting: [], done: [] }
  items.forEach((item, index) => byKey[keyOf(item, index)].push(item))
  if (byKey['needs-you'].length === 0 && byKey.working.length === 0 && byKey.waiting.length === 0) return []
  return (['needs-you', 'working', 'waiting', 'done'] as const)
    .map((key) => ({ key, label: CHAT_GROUP_LABELS[key], items: byKey[key] }))
    .filter((group) => group.items.length > 0)
}
