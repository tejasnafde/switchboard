/**
 * Which stored system rows draw their own timeline row (a divider line or an
 * alert) and so need no "System" turn header, and which an older build stored
 * that the timeline leaves out.
 */
import type { ChatMessage } from '@shared/types'
import {
  APPROVAL_RESULT_MARKER_PREFIX,
  isAutoHubStartRow,
  parseApprovalResultMarker,
} from '@shared/agent-approval-cards'
import { HUB_UPDATE_MARKER_PREFIX } from '@shared/hub'
import { MERGE_BACK_MARKER_PREFIX } from '@shared/merge-back'
import { PEER_UNDELIVERED_MARKER_PREFIX } from '@shared/peer-links'

const OWN_ROW_PREFIXES = [
  APPROVAL_RESULT_MARKER_PREFIX,
  HUB_UPDATE_MARKER_PREFIX,
  MERGE_BACK_MARKER_PREFIX,
  PEER_UNDELIVERED_MARKER_PREFIX,
]

/** A system row drawn as its own line or alert, never under a "System" header. */
export function drawsOwnTimelineRow(message: ChatMessage): boolean {
  return message.role === 'system' && OWN_ROW_PREFIXES.some((p) => message.content.startsWith(p))
}

/**
 * A row the timeline leaves out: the "Start child chats" row an older build
 * wrote after an auto-start, which only repeated the start_children tool row.
 */
export function isHiddenSystemRow(message: ChatMessage): boolean {
  if (message.role !== 'system' || !message.content.startsWith(APPROVAL_RESULT_MARKER_PREFIX)) return false
  const row = parseApprovalResultMarker(message.content)
  return row !== null && isAutoHubStartRow(row)
}
