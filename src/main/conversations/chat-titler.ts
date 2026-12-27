/**
 * Names a new chat from its first turn.
 *
 * The backend already seeds a title as it accepts that turn: the first words
 * of the message. This replaces the seed with a short title a cheap model
 * writes, straight away when the message says what the chat is about. A short
 * opener ("hi", a bare link) names nothing, so that chat waits for the first
 * reply: until its turn ends, however it ends, or has run for
 * `TITLE_LONG_TURN_MS`.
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

/** How long a short opener waits for a reply; a first turn can run for an hour. */
export const TITLE_LONG_TURN_MS = 20_000

/** Whether a first message can name its chat without the reply. */
function namesChat(message: string): boolean {
  const text = message.replace(/https?:\/\/\S+/gi, ' ').trim()
  // The length covers a language written without spaces.
  return text.split(/\s+/).length >= 4 || text.length >= 20
}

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
  longTurnMs?: number
  wait?: (ms: number) => Promise<void>
}

/** One chat's turn at the models: naming it, or writing its title again. */
interface TitleJob {
  chatId: string
  run: () => Promise<void>
}

export class ChatTitler {
  /** Chats this run seeded and has not named, each with its long-turn timer. */
  private readonly seeded = new Map<string, ReturnType<typeof setTimeout>>()
  /** Calls in flight, so a second turn end cannot start a second call. */
  private readonly running = new Set<string>()
  /** Work waiting for a turn at the models, oldest first. */
  private readonly waiting: TitleJob[] = []
  /** The app is closing: the database may be gone, so a late result writes nothing. */
  private stopped = false

  constructor(private readonly deps: ChatTitlerDeps) {}

  /** The backend has just written a chat's seed title: its first turn is this one. */
  onChatSeeded(id: string): void {
    const chatId = this.deps.rootId(id)
    clearTimeout(this.seeded.get(chatId))
    const timer = setTimeout(() => this.onTurnEnded(chatId), this.deps.longTurnMs ?? TITLE_LONG_TURN_MS)
    timer.unref?.()
    this.seeded.set(chatId, timer)
    try {
      if (namesChat(this.deps.firstTurn(chatId)?.firstMessage ?? '')) this.onTurnEnded(chatId)
    } catch (err) {
      // The turn was accepted; its title can still come when it ends.
      log.warn(`could not read the first message of ${chatId}`, err)
    }
  }

  /** A turn ended, however it ended. Names the chat when that turn was its first. */
  onTurnEnded(id: string): void {
    const chatId = this.deps.rootId(id)
    const timer = this.seeded.get(chatId)
    if (timer === undefined) return
    clearTimeout(timer)
    this.seeded.delete(chatId)
    if (!this.running.has(chatId)) this.enqueue({ chatId, run: () => this.name(chatId) })
  }

  /** The app is closing: nothing more is started, and nothing waits. */
  stop(): void {
    this.stopped = true
    for (const timer of this.seeded.values()) clearTimeout(timer)
    this.seeded.clear()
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
    await this.ask(chatId, titlePrompt(turn), requestId)
  }

  private async ask(chatId: string, prompt: string, requestId: string): Promise<void> {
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
