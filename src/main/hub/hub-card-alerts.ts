/**
 * Card alerts: an open child that waits on an approval, question or plan card
 * for `HUB_CARD_ALERT_MS` sends its parent one update (a `blocked` wake, so it
 * takes the wake path's idle rules and batching) and tells the owner. One
 * alert per card; a card answered before the threshold sends nothing. The
 * parent still cannot answer the card: only the owner can.
 *
 * In memory: a restart drops the timers, and a card that outlives the restart
 * was already expired by its session's end.
 */
import { HUB_CARD_ALERT_MS, type HubCardKind } from '@shared/hub'

export interface HubCardAlertHost {
  /** The parent of an open child, or null (not a child, or the flag is off). */
  parentOf(childId: string): string | null
  /** The card still waits for the user. */
  stillOpen(threadId: string, key: string): boolean
  alert(parentId: string, childId: string, card: OpenCard): void
  /** A card the parent was told about closed: its update is old news. */
  answered(childId: string): void
}

export interface OpenCard {
  kind: HubCardKind
  summary: string
  /** When the card opened (ms). */
  at: number
}

interface Tracked extends OpenCard {
  threadId: string
  timer: ReturnType<typeof setTimeout>
  alerted?: true
}

export class HubCardAlerts {
  /** Open cards of open children, by child root id, then card key. */
  private readonly cards = new Map<string, Map<string, Tracked>>()

  constructor(
    private readonly host: HubCardAlertHost,
    private readonly now: () => number = Date.now,
  ) {}

  opened(childId: string, threadId: string, key: string, card: Omit<OpenCard, 'at'>): void {
    this.waiting(childId) // drops cards that closed with no event
    if (this.cards.get(childId)?.has(key) || !this.host.parentOf(childId)) return
    const timer = setTimeout(() => this.fire(childId, key), HUB_CARD_ALERT_MS)
    timer.unref?.()
    const byKey = this.cards.get(childId) ?? new Map<string, Tracked>()
    byKey.set(key, { ...card, at: this.now(), threadId, timer })
    this.cards.set(childId, byKey)
  }

  closed(childId: string, key: string): void {
    const t = this.cards.get(childId)?.get(key)
    if (!t) return
    clearTimeout(t.timer)
    this.drop(childId, key)
    if (t.alerted) this.host.answered(childId)
  }

  /** The oldest card the child still waits on, or null. */
  waiting(childId: string): OpenCard | null {
    let oldest: OpenCard | null = null
    for (const [key, t] of this.cards.get(childId) ?? []) {
      // A plan clears with no event of its own.
      if (!this.host.stillOpen(t.threadId, key)) {
        this.closed(childId, key)
        continue
      }
      if (!oldest || t.at < oldest.at) oldest = { kind: t.kind, summary: t.summary, at: t.at }
    }
    return oldest
  }

  stop(): void {
    for (const byKey of this.cards.values()) for (const t of byKey.values()) clearTimeout(t.timer)
    this.cards.clear()
  }

  private fire(childId: string, key: string): void {
    const t = this.cards.get(childId)?.get(key)
    if (!t) return
    if (!this.host.stillOpen(t.threadId, key)) {
      this.drop(childId, key)
      return
    }
    // Kept until it closes, so list_children still shows it; the timer is spent.
    const parentId = this.host.parentOf(childId)
    t.alerted = true
    if (parentId) this.host.alert(parentId, childId, { kind: t.kind, summary: t.summary, at: t.at })
  }

  private drop(childId: string, key: string): void {
    const byKey = this.cards.get(childId)
    byKey?.delete(key)
    if (byKey?.size === 0) this.cards.delete(childId)
  }
}
