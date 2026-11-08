/**
 * Coalesces `hub.children-changed` per parent chat.
 *
 * Twenty call sites publish it, and a parent whose children are working fires
 * it many times a second. Every client then re-reads the parent's view for each
 * one, and a client that cannot read the event pays for it in other ways: an
 * Android build before 0.5.26 drew one notice row per event and grew its feed
 * without bound. Its sibling `hub-remote:children-changed` has been coalesced
 * the same way from the start.
 *
 * Trailing edge, so the last state always goes out: the event carries no state
 * of its own, and a reader asks for the view after it, so dropping the leading
 * one costs nothing and dropping the last one would leave a stale view.
 */
import { HUB_CHANGED_COALESCE_MS } from '@shared/hub'

export class HubChangeCoalescer {
  private readonly pending = new Set<string>()
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly publish: (parentId: string) => void,
    private readonly coalesceMs = HUB_CHANGED_COALESCE_MS,
  ) {}

  changed(parentId: string): void {
    this.pending.add(parentId)
    if (this.timer) return
    this.timer = setTimeout(() => this.flush(), this.coalesceMs)
    this.timer.unref?.()
  }

  /** Send what is waiting now, e.g. so a test need not wait out the window. */
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    const ids = [...this.pending]
    this.pending.clear()
    for (const id of ids) this.publish(id)
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.pending.clear()
  }
}
