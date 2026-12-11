/**
 * A chat that moved to another machine, as the phone shows it (rules in
 * `@shared/chat-move`, the same vectors as desktop and Android in
 * `tests/fixtures/chat-move-cases.json`). The phone only displays a move: a
 * departed chat's row hides once its target is listed, and the chat opens
 * read-only with a banner naming where it went.
 */
import {
  departedBannerText,
  isConversationMoveState,
  moveRowKey,
  movedRowVisibility,
  type MoveListRow,
  type SessionMoveField,
} from '@shared/chat-move'

export { isMoveReadOnly } from '@shared/chat-move'

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null)

/** The wire row's `move` field; anything malformed reads as absent, part by part. */
export function parseMoveField(raw: unknown): SessionMoveField | undefined {
  const field = record(raw)
  if (!field) return undefined
  const out: SessionMoveField = {}
  if (isConversationMoveState(field.state)) out.state = field.state
  const to = record(field.movedTo)
  const toInstall = text(to?.installId)
  if (to && toInstall) {
    out.movedTo = {
      installId: toInstall,
      conversationId: text(to.conversationId),
      ...(typeof to.label === 'string' ? { label: to.label } : {}),
    }
  }
  const from = record(field.movedFrom)
  const fromInstall = text(from?.installId)
  const fromId = text(from?.conversationId)
  if (from && fromInstall && fromId && typeof from.movedAt === 'number') {
    out.movedFrom = { installId: fromInstall, conversationId: fromId, movedAt: from.movedAt }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** One connection's chats as the visibility rule reads them. */
export interface PhoneMoveMachine {
  connectionId: string
  /** From the backend's `ready` descriptor; a connection without one is never matched. */
  installId: string | null | undefined
  connected: boolean
  rows: readonly { id: string; updatedAt: number; move?: unknown }[]
}

/** The phone's row key, `connectionId:id` (the chat store's `threadKey`). */
export function phoneMoveKey(connectionId: string, id: string): string {
  return `${connectionId}:${id}`
}

/** Rows every list hides and rows it marks diverged, across all the phone's connections. */
export function phoneMoveVisibility(machines: readonly PhoneMoveMachine[]): {
  hidden: Set<string>
  diverged: Set<string>
} {
  const rows: MoveListRow[] = []
  // Two routes to one machine are two connections with one install id: both rows follow it.
  const phoneKeys = new Map<string, string[]>()
  const connected = new Set<string>()
  for (const m of machines) {
    if (!m.installId) continue
    if (m.connected) connected.add(m.installId)
    for (const row of m.rows) {
      const key = moveRowKey(m.installId, row.id)
      const known = phoneKeys.get(key)
      if (known) known.push(phoneMoveKey(m.connectionId, row.id))
      else {
        phoneKeys.set(key, [phoneMoveKey(m.connectionId, row.id)])
        rows.push({ installId: m.installId, id: row.id, updatedAt: row.updatedAt, move: parseMoveField(row.move) })
      }
    }
  }
  const { hidden, diverged } = movedRowVisibility(rows, connected)
  const toPhone = (keys: Set<string>) => new Set([...keys].flatMap((k) => phoneKeys.get(k) ?? []))
  return { hidden: toPhone(hidden), diverged: toPhone(diverged) }
}

export interface MoveBanner {
  text: string
  /** The moved chat on a connection this phone holds, or null when it cannot be opened from here. */
  open: { connectionId: string; conversationId: string } | null
}

/** The read-only banner of a chat that left or is leaving; null for any other chat. */
export function moveBanner(
  move: SessionMoveField | null | undefined,
  holders: readonly { connectionId: string; installId: string | null | undefined }[],
): MoveBanner | null {
  if (move?.state === 'departing') return { text: 'Moving to another machine', open: null }
  if (move?.state !== 'departed') return null
  const to = move.movedTo
  const holder = to ? holders.find((h) => h.installId && h.installId === to.installId) : undefined
  return {
    text: departedBannerText(to?.label),
    open:
      holder && to?.conversationId ? { connectionId: holder.connectionId, conversationId: to.conversationId } : null,
  }
}
