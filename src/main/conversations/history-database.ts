/**
 * Database-first history reads: serve the newest window directly from SQLite
 * without touching provider transcript files, and answer single-row lookups for
 * provisional database ids before background transcript reconciliation lands.
 */
import type { ChatLoadTiming } from '@shared/perf-chat'
import { historyWindowLimit } from '@shared/phone-history-window'
import type { ChatMessage } from '@shared/types'
import {
  conversationSessionHints,
  getMessageByIdInFamily,
  listConversationSegments,
  readNewestDatabaseMessages,
  threadFamilyIds,
} from '../db/database'
import { armedSecretScope } from '../db/secret-mask'
import { mergeConversationMessages } from '../agent/dedupe-messages'
import { enrichMessagesWithDisplayBody } from '../ipc/enrich-display-body'
import { createMainLogger } from '../logger'
import { maskMessages, type ConversationHistoryWindow } from './history'

const log = createMainLogger('conversations:history-database')

/** Extra DB rows fetched so collapsing duplicate stored task notices still fills the window. */
const DB_WINDOW_DEDUPE_MARGIN = 32

function emptyDatabaseTiming(): ChatLoadTiming {
  return {
    readMs: 0,
    parseMs: 0,
    diskMs: 0,
    dbMs: 0,
    mergeMs: 0,
    enrichMs: 0,
    diskBytes: 0,
    diskLines: 0,
    cacheHits: 0,
    prefixSkips: 0,
    hashMs: 0,
    indexHits: 0,
    databaseOnly: true,
  }
}

function maskForConversation(conversationId: string, messages: ChatMessage[]): ChatMessage[] {
  const scope = armedSecretScope(conversationId)
  return scope === null ? messages : maskMessages(scope, messages)
}

/**
 * Whether this conversation may have provider JSONL transcripts on disk.
 * Pure ACP/Cursor chats without Claude or Codex segments live solely in SQLite,
 * so a database window needs no follow-up transcript reconciliation.
 */
function mayHaveDiskTranscripts(conversationId: string, familyIds: readonly string[], agentType?: string): boolean {
  if (agentType === 'claude-code' || agentType === 'codex') return true
  if (conversationSessionHints(conversationId).length > 0) return true
  if (
    listConversationSegments(conversationId).some(
      (segment) => segment.provider === 'claude-code' || segment.provider === 'codex',
    )
  ) {
    return true
  }
  return familyIds.some((id) => !id.startsWith('agent_') && !id.startsWith('import_'))
}

/**
 * Serve the newest history window from SQLite alone without touching any
 * transcript file. Returns null when SQLite holds no rows for the family, so
 * the caller falls back to the full disk+DB window loader.
 */
export function loadConversationHistoryDatabaseWindow(
  conversationId: string,
  request: { limit?: number },
  agentType?: string,
): ConversationHistoryWindow | null {
  const timing = emptyDatabaseTiming()
  const limit = historyWindowLimit(request.limit)
  const metaStart = performance.now()
  const familyIds = threadFamilyIds(conversationId)
  const reconcile = mayHaveDiskTranscripts(conversationId, familyIds, agentType)
  timing.dbMs += performance.now() - metaStart

  const read = readNewestDatabaseMessages(familyIds, limit + DB_WINDOW_DEDUPE_MARGIN, (ms) => {
    timing.dbMs += ms
  })
  if (read.messages.length === 0) return null

  const mergeStart = performance.now()
  const deduped = mergeConversationMessages([], read.messages)
  const start = Math.max(0, deduped.length - limit)
  const sliced = deduped.slice(start)
  timing.mergeMs = performance.now() - mergeStart

  const enrichStart = performance.now()
  // Stored rows already carry their own displayBody, pillsMeta and images;
  // passing an empty enrichment map applies only attachment-chip derivation
  // without scanning older user rows.
  const enriched = enrichMessagesWithDisplayBody(sliced, new Map())
  const messages = maskForConversation(conversationId, enriched)
  timing.enrichMs = performance.now() - enrichStart

  const truncated = read.truncated || start > 0
  return {
    messages,
    total: deduped.length + (read.truncated ? 1 : 0),
    truncated,
    nextBeforeId: truncated && messages.length > 0 ? messages[0].id : null,
    cursorReset: false,
    familyIds,
    diskMessageCount: 0,
    databaseMessageCount: read.rowsRead,
    timing,
    reconcile,
  }
}

/**
 * Read one stored message by id from SQLite, masked for live saved secrets.
 * Fallback for `app:load-tool-call` / `app:load-history-image` while a
 * database-first window is on screen before transcript reconciliation swaps in
 * canonical disk ids.
 */
export function loadDatabaseMessageById(conversationId: string, messageId: string): ChatMessage | undefined {
  try {
    const message = getMessageByIdInFamily(threadFamilyIds(conversationId), messageId)
    return message ? maskForConversation(conversationId, [message])[0] : undefined
  } catch (err) {
    log.warn('failed to read stored message by id', { conversationId, messageId, err })
    return undefined
  }
}
