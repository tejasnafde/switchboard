/**
 * Which agent CLIs the auto-updater is replacing right now. A session of that
 * agent waits here before it spawns, so it never starts a binary mid-install.
 * Kept apart from `cli-updater.ts` so the registry can import it without the
 * updater's dependencies.
 */
import { createMainLogger } from '../logger'

const log = createMainLogger('provider:cli-update-gate')

const updating = new Map<string, Promise<void>>()

/** An update command is killed after 5 minutes; the registry read takes up to 20 s more. */
export const CLI_UPDATE_RUN_TIMEOUT_MS = 5 * 60 * 1000
const MAX_WAIT_MS = CLI_UPDATE_RUN_TIMEOUT_MS + 60 * 1000

/**
 * Marks `agent` as updating until the returned function is called. Returns
 * null when an update of that agent is already marked.
 */
export function beginCliUpdate(agent: string): (() => void) | null {
  if (updating.has(agent)) return null
  let finish!: () => void
  updating.set(
    agent,
    new Promise<void>((resolve) => {
      finish = resolve
    }),
  )
  return () => {
    updating.delete(agent)
    finish()
  }
}

/**
 * Resolves once no update of `agent` runs, or after `maxMs`. The update's own
 * command is killed at its timeout, so the bound is only a backstop.
 */
export async function waitForCliUpdate(agent: string, maxMs = MAX_WAIT_MS): Promise<void> {
  const pending = updating.get(agent)
  if (!pending) return
  log.info('session waits for the cli update to finish', { agent })
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = await Promise.race([
    pending.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), maxMs)
    }),
  ])
  clearTimeout(timer)
  if (timedOut) log.warn('cli update still running after the wait, the session starts anyway', { agent })
}
