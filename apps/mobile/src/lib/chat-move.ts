/**
 * A chat that moved to another machine, as the phone shows it (rules in
 * `@shared/chat-move`, the same vectors as desktop and Android in
 * `tests/fixtures/chat-move-cases.json`). The phone only displays a move: a
 * departed chat's row hides once its target is listed, and the chat opens
 * with a banner naming where it went. Its composer stays: a send goes to the
 * copy on the machine that holds the chat now (`phoneSendRoute`). Only a chat
 * that is still departing is read-only.
 */
import {
  departedBannerText,
  isConversationMoveState,
  moveRowKey,
  moveSendTarget,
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

/**
 * One machine's project page with Home's verdict: the rule reads every
 * connection's cached chats, with this page's own rows in place of the cached
 * copies of the same chats. The page keeps the rows it does not hide and marks
 * the keys in `diverged` (`phoneMoveKey`).
 */
export function projectPageRows<R extends { id: string; updated_at: number; move?: unknown }>(
  connectionId: string,
  pageRows: readonly R[],
  machines: readonly PhoneMoveMachine[],
): { rows: R[]; diverged: Set<string> } {
  const pageIds = new Set(pageRows.map((row) => row.id))
  const { hidden, diverged } = phoneMoveVisibility(
    machines.map((m) =>
      m.connectionId === connectionId
        ? {
            ...m,
            rows: [
              ...pageRows.map((row) => ({ id: row.id, updatedAt: row.updated_at, move: row.move })),
              ...m.rows.filter((row) => !pageIds.has(row.id)),
            ],
          }
        : m,
    ),
  )
  return { rows: pageRows.filter((row) => !hidden.has(phoneMoveKey(connectionId, row.id))), diverged }
}

export interface MoveBanner {
  text: string
  /** The moved chat on a connection this phone holds, or null when it cannot be opened from here. */
  open: { connectionId: string; conversationId: string } | null
}

/** The banner of a chat that left or is leaving; null for any other chat. */
export function moveBanner(
  move: SessionMoveField | null | undefined,
  holders: readonly { connectionId: string; installId: string | null | undefined }[],
): MoveBanner | null {
  if (move?.state === 'departing') return { text: 'Moving to another machine', open: null }
  if (move?.state !== 'departed') return null
  const to = move.movedTo
  const holder = to ? holders.find((h) => h.installId && h.installId === to.installId) : undefined
  return {
    text: moveSendTarget(move)
      ? `${departedBannerText(to?.label)}. Messages you send go there.`
      : departedBannerText(to?.label),
    open:
      holder && to?.conversationId ? { connectionId: holder.connectionId, conversationId: to.conversationId } : null,
  }
}

/** A phone connection as a send route reads it. */
export interface PhoneSendConnection {
  connectionId: string
  installId: string | null | undefined
  connected: boolean
}

export type PhoneSendRoute =
  | { kind: 'here' }
  | { kind: 'holder'; connectionId: string; conversationId: string }
  | { kind: 'unreachable'; label: string; notice: string }

/**
 * Where a send typed in this chat goes. A departed chat sends to its copy on
 * the machine that holds it now, through a connected route to that machine;
 * with none the message stays in the composer. Any other chat (a departing one
 * has no composer) sends here.
 */
export function phoneSendRoute(
  move: SessionMoveField | null | undefined,
  connections: readonly PhoneSendConnection[],
): PhoneSendRoute {
  const target = moveSendTarget(move)
  if (!target) return { kind: 'here' }
  const holder = connections.find((c) => c.connected && c.installId && c.installId === target.installId)
  if (holder) return { kind: 'holder', connectionId: holder.connectionId, conversationId: target.conversationId }
  const label = move?.movedTo?.label?.trim() || 'The other machine'
  return { kind: 'unreachable', label, notice: `${label} is not reachable from this phone. Your message is kept.` }
}

/** Text and images a departed chat hands to the chat that holds it now, until that screen sends them. */
export interface MovedSend {
  text: string
  images: { url: string; mimeType: string }[]
}

const movedSends = new Map<string, MovedSend>()

/** Leave a send for the screen of `key` (the chat store's `threadKey`) to pick up once it opens. */
export function handOffMovedSend(key: string, send: MovedSend): void {
  movedSends.set(key, send)
}

/** The send left for `key`, removed as it is read. */
export function takeMovedSend(key: string): MovedSend | undefined {
  const send = movedSends.get(key)
  movedSends.delete(key)
  return send
}
