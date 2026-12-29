/**
 * How many times a chat title is asked for, and of whom.
 *
 * A runner is one model on one account. They are tried in order: each gets a
 * first try and `retries` more, with a short wait between, and a runner that
 * never answers hands the chat to the next one. A signed-out account does so
 * at once, since asking it again gives the same answer. When none answers, the chat
 * keeps the seed title its first message gave it, which is why nothing here
 * throws: a title is a nicety, not part of the turn.
 */
import { sanitizeModelTitle } from '@shared/chat-titles'
import { createMainLogger } from '../logger'

const log = createMainLogger('chat:title-attempts')

/** The account is signed out: no further try on it can work. */
export class TitleSignedOutError extends Error {}

export interface TitleRunner {
  /** Named in the log line, never a credential: "claude-haiku-5-5 on claude-work". */
  readonly label: string
  /** The model's answer as text. Rejects on a timeout, a refusal or a dead CLI. */
  run(prompt: string, timeoutMs: number): Promise<string>
}

export interface TitleAttemptOptions {
  timeoutMs: number
  /** Tries after the first, per runner. */
  retries: number
  /** Wait before try n (1-based), in ms. */
  backoffMs?: (attempt: number) => number
  wait?: (ms: number) => Promise<void>
  onProblem?: (runner: string, attempt: number, err: unknown) => void
}

export interface TitleAttemptResult {
  title: string
  runner: string
  /** 1 for the first try. */
  attempt: number
}

const defaultBackoff = (attempt: number): number => 2000 * attempt

export async function runTitleAttempts(
  runners: readonly TitleRunner[],
  prompt: string,
  opts: TitleAttemptOptions,
): Promise<TitleAttemptResult | null> {
  const wait = opts.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const backoff = opts.backoffMs ?? defaultBackoff
  for (const runner of runners) {
    for (let attempt = 1; attempt <= opts.retries + 1; attempt++) {
      if (attempt > 1) await wait(backoff(attempt - 1))
      try {
        const title = sanitizeModelTitle(await runner.run(prompt, opts.timeoutMs))
        if (title !== null) return { title, runner: runner.label, attempt }
        problem(opts, runner.label, attempt, new Error('the answer named nothing'))
      } catch (err) {
        problem(opts, runner.label, attempt, err)
        if (err instanceof TitleSignedOutError) break
      }
    }
  }
  return null
}

/** Every try that comes to nothing is logged, whether or not the caller watches. */
function problem(opts: TitleAttemptOptions, runner: string, attempt: number, err: unknown): void {
  log.debug(`title try ${attempt} on ${runner} came to nothing`, err)
  opts.onProblem?.(runner, attempt, err)
}
