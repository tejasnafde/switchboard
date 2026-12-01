import { AGENT_CREATE_BUDGET, AGENT_WRITE_BUDGET, AGENT_WRITE_WINDOW_MS } from '@shared/agent-host-writes'

/**
 * Pull request writes per chat inside a sliding window. Counted when a write
 * reaches its card, approved or not (a create without a card: when it reaches
 * the host): an agent that keeps asking is the thing
 * this stops, and every ask interrupts the user. `ipc/html-live.ts` reuses it
 * per device session for a phone's Open on desktop requests.
 */
export class AgentWriteBudget {
  private stamps = new Map<string, number[]>()

  constructor(
    private readonly limit = AGENT_WRITE_BUDGET,
    private readonly windowMs = AGENT_WRITE_WINDOW_MS,
    private readonly now: () => number = Date.now,
    /** What is counted, in the refusal ("pull request writes"). */
    private readonly noun = 'pull request writes',
  ) {}

  /** Charge one write, or return the refusal the model is shown. */
  take(chatId: string): { ok: true } | { ok: false; message: string; waitS: number } {
    const now = this.now()
    const recent = (this.stamps.get(chatId) ?? []).filter((t) => now - t < this.windowMs)
    if (recent.length >= this.limit) {
      const waitS = Math.max(1, Math.ceil((recent[0] + this.windowMs - now) / 1000))
      this.stamps.set(chatId, recent)
      return {
        ok: false,
        waitS,
        message:
          `This chat has asked for ${this.limit} ${this.noun} in the last ${Math.round(this.windowMs / 60_000)} minutes, which is the limit. ` +
          `Nothing was sent. Tell the user what is left to do, or try again in ${waitS} seconds.`,
      }
    }
    recent.push(now)
    this.stamps.set(chatId, recent)
    return { ok: true }
  }
}

/** The pull requests one chat asks to open: a budget of their own, apart from the other writes. */
export function createPullRequestBudget(now: () => number = Date.now): AgentWriteBudget {
  return new AgentWriteBudget(AGENT_CREATE_BUDGET, AGENT_WRITE_WINDOW_MS, now, 'pull request creates')
}
