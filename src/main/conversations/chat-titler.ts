/**
 * Names a new chat from its first turn.
 *
 * The backend already seeds a title as it accepts that turn: the first words
 * of the message. This replaces the seed with a short title a cheap model
 * writes from the first message and the first reply, once that turn ends.
 *
 * Three rules hold it in place, and all three live in SQL (`db/conversations`):
 * only a chat still on its seed is asked about, only one call is out per chat
 * (its request id), and a rename always wins, because it clears that id and a
 * result with no claim is dropped. A chat whose turn is older than this run is
 * never touched: the chat has to have been seeded here, which only its own
 * first turn does. So no old chat is ever renamed.
 */
import { randomUUID } from 'node:crypto'
import {
  generateTitlesChoice,
  regenerateTitlePrompt,
  titleContextRows,
  titlePrompt,
  TITLE_MODEL_AUTO,
  type TitleContextRow,
} from '@shared/chat-titles'
import { beginAutoTitle, beginTitleRegeneration, cancelAutoTitle, finishAutoTitle } from '../db/conversations'
import { createMainLogger } from '../logger'
import { perfSpan } from '../perf'
import { runTitleAttempts, type TitleRunner } from './title-attempts'

const log = createMainLogger('chat:titler')

/** One call gets this long to answer, and two more tries after the first. */
export const TITLE_TIMEOUT_MS = 25_000
export const TITLE_RETRIES = 2

/**
 * Titles written at once. Each one is a model call and, for Codex, a child
 * process, so a person who starts eight chats in a row must not start eight
 * of those together on a laptop. The rest wait their turn; none is dropped.
 */
export const TITLE_AT_ONCE = 2

/**
 * A turn end waits this long before the title is written. Claude can report an
 * error just after it ends a turn, and Stop ends one too; both arrive within
 * a tick or two, and neither names a chat.
 */
export const TITLE_SETTLE_MS = 1500

const ENDED_BEFORE_SEED_MAX = 64

export interface ChatTitlerDeps {
  /** The chat row every id belongs to. A live event can carry a rotated session id. */
  rootId: (id: string) => string
  /** The turn the title is written from. Null when the chat has no readable turn. */
  firstTurn: (chatId: string) => { firstMessage: string; firstReply?: string } | null
  /** The chat as it stands, oldest first, for a title the user asked for again. */
  chatRows: (chatId: string) => TitleContextRow[]
  /** What the chat is called now, for the same. */
  currentTitle: (chatId: string) => string | null
  /** Who to ask, in order. */
  runners: (choice: { model: string }) => Promise<TitleRunner[]>
  /** Settings > Chat & agents. */
  settings: () => { enabled: boolean; model: string }
  /** The chat's title changed: tell every client. */
  broadcast: (chatId: string) => void
  timeoutMs?: number
  retries?: number
  settleMs?: number
  wait?: (ms: number) => Promise<void>
}

/** One chat's turn at the models: naming it, or writing its title again. */
interface TitleJob {
  chatId: string
  run: () => Promise<void>
}

export class ChatTitler {
  /** Chats this run seeded, so only a chat's own first turn starts a call. */
  private readonly seeded = new Set<string>()
  /** Calls in flight, so a second turn end cannot start a second call. */
  private readonly running = new Set<string>()
  /** Work waiting for a turn at the models, oldest first. */
  private readonly waiting: TitleJob[] = []
  /** Chats whose turn has just ended, held in case an error follows it. */
  private readonly settling = new Set<string>()
  /**
   * Chats whose turn ended before a seed was written. The turn is handed to
   * the agent before its seed commits, so a fast first turn can end first.
   */
  private readonly endedBeforeSeed = new Set<string>()
  /** Running calls whose first turn was lost after they started: their result is dropped. */
  private readonly lost = new Set<string>()
  /** The app is closing: the database may be gone, so a late result writes nothing. */
  private stopped = false

  constructor(private readonly deps: ChatTitlerDeps) {}

  /** The backend has just written a chat's seed title: its first turn is this one. */
  onChatSeeded(id: string): void {
    const chatId = this.deps.rootId(id)
    this.seeded.add(chatId)
    if (this.endedBeforeSeed.delete(chatId)) this.onTurnEnded(chatId)
  }

  /**
   * The chat's first turn ended without finishing: it errored, or the session
   * stopped. The chat keeps its seed. Naming it from a turn that failed, at
   * some later turn days from now, would rename a chat under the user.
   */
  onFirstTurnLost(id: string): void {
    const chatId = this.deps.rootId(id)
    this.seeded.delete(chatId)
    this.endedBeforeSeed.delete(chatId)
    this.settling.delete(chatId)
    if (this.running.has(chatId)) this.lost.add(chatId)
    const queued = this.waiting.findIndex((job) => job.chatId === chatId)
    if (queued >= 0) this.waiting.splice(queued, 1)
  }

  /** A turn ended. Names the chat when that turn was its first. */
  onTurnEnded(id: string): void {
    const chatId = this.deps.rootId(id)
    if (!this.seeded.has(chatId)) {
      this.rememberEndBeforeSeed(chatId)
      return
    }
    this.seeded.delete(chatId)
    if (this.running.has(chatId) || this.settling.has(chatId)) return
    // A moment for an error or a Stop that follows this end to take it back.
    this.settling.add(chatId)
    const timer = setTimeout(() => {
      if (!this.settling.delete(chatId)) return
      this.enqueue({ chatId, run: () => this.name(chatId) })
    }, this.deps.settleMs ?? TITLE_SETTLE_MS)
    timer.unref?.()
  }

  // ponytail: old chats end turns too and are never seeded, so only the newest few are kept.
  private rememberEndBeforeSeed(chatId: string): void {
    this.endedBeforeSeed.delete(chatId)
    this.endedBeforeSeed.add(chatId)
    if (this.endedBeforeSeed.size > ENDED_BEFORE_SEED_MAX) {
      const oldest = this.endedBeforeSeed.values().next().value
      if (oldest !== undefined) this.endedBeforeSeed.delete(oldest)
    }
  }

  /** The app is closing: nothing more is started, and nothing waits. */
  stop(): void {
    this.stopped = true
    this.seeded.clear()
    this.endedBeforeSeed.clear()
    this.settling.clear()
    this.waiting.length = 0
  }

  private enqueue(job: TitleJob): void {
    this.waiting.push(job)
    this.pump()
  }

  /** Starts as much waiting work as the limit allows. */
  private pump(): void {
    while (this.running.size < TITLE_AT_ONCE) {
      const job = this.waiting.shift()
      if (job === undefined) return
      this.running.add(job.chatId)
      void job
        .run()
        .catch((err: unknown) => {
          // A title is a nicety: a failure here leaves the chat as it is.
          log.warn(`naming ${job.chatId} failed`, err)
        })
        .finally(() => {
          this.running.delete(job.chatId)
          this.lost.delete(job.chatId)
          this.pump()
        })
    }
  }

  /**
   * The user asked for this chat's title again. Unlike the automatic path this
   * runs for any chat, however it was named and however old it is, and it
   * reads the chat as it stands rather than its first turn alone. The settings
   * toggle does not gate it: the user asked for this one by hand.
   *
   * Answers why it could not run, or null when it started.
   */
  async regenerate(id: string): Promise<string | null> {
    const chatId = this.deps.rootId(id)
    const rows = this.deps.chatRows(chatId)
    if (rows.length === 0) return 'This chat has nothing to name yet.'
    const currentTitle = this.deps.currentTitle(chatId) ?? ''
    const prompt = regenerateTitlePrompt({ currentTitle, rows: titleContextRows(rows) })
    // Claimed now, so a second press is refused and the row reads as pending,
    // while the model work waits its turn with the rest.
    const requestId = randomUUID()
    if (!beginTitleRegeneration(chatId, requestId)) return 'A title is already being written for this chat.'
    this.enqueue({ chatId, run: () => this.ask(chatId, prompt, requestId) })
    return null
  }

  private async name(chatId: string): Promise<void> {
    const settings = this.deps.settings()
    if (!generateTitlesChoice(String(settings.enabled))) return
    const turn = this.deps.firstTurn(chatId)
    if (!turn || turn.firstMessage.trim() === '') return
    const requestId = randomUUID()
    if (!beginAutoTitle(chatId, requestId)) return
    await this.ask(chatId, titlePrompt(turn), requestId, true)
  }

  /** `fromFirstTurn`: an automatic title, dropped when that turn is lost. A regeneration is not. */
  private async ask(chatId: string, prompt: string, requestId: string, fromFirstTurn = false): Promise<void> {
    const settings = this.deps.settings()
    // The row reads as pending from here, so a client can show it as such.
    this.deps.broadcast(chatId)
    const span = perfSpan('chat.title', { chatId })
    try {
      const runners = await this.deps.runners({ model: settings.model || TITLE_MODEL_AUTO })
      if (runners.length === 0) {
        cancelAutoTitle(chatId, requestId)
        log.info(`no signed-in account can name ${chatId}; it keeps the title it has`)
        span.end({ outcome: 'no-account' })
        return
      }
      const result = await runTitleAttempts(runners, prompt, {
        timeoutMs: this.deps.timeoutMs ?? TITLE_TIMEOUT_MS,
        retries: this.deps.retries ?? TITLE_RETRIES,
        ...(this.deps.wait ? { wait: this.deps.wait } : {}),
        onProblem: (runner, attempt, err) => log.debug(`title try ${attempt} on ${runner} came to nothing`, err),
      })
      // The claim is cleared at the next start (the migration), so nothing is written now.
      if (this.stopped) return
      if (fromFirstTurn && this.lost.has(chatId)) {
        cancelAutoTitle(chatId, requestId)
        span.end({ outcome: 'lost' })
        return
      }
      if (result === null) {
        cancelAutoTitle(chatId, requestId)
        log.info(`no model named ${chatId}; it keeps the title it has`)
        span.end({ outcome: 'none' })
        return
      }
      const applied = finishAutoTitle(chatId, requestId, result.title)
      span.end({ outcome: applied ? 'named' : 'superseded', runner: result.runner, attempt: result.attempt })
      if (!applied) log.info(`${chatId} was renamed while its title was being written; the rename stands`)
    } catch (err) {
      if (this.stopped) return
      cancelAutoTitle(chatId, requestId)
      span.end({ outcome: 'failed' })
      throw err
    } finally {
      if (!this.stopped) this.deps.broadcast(chatId)
    }
  }
}
