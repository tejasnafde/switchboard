/**
 * Reopen timing as `[perf]` log lines:
 * - `cold <mark> <ms>`: each mark once per launch, from the JS bundle start
 *   (index.ts imports this first; the native start before it is not counted);
 * - `warm live <ms>`: from a return to the foreground to the first frame a
 *   socket receives after it.
 */
import { createLogger } from '@shared/logger'

const log = createLogger('perf')
const startedAt = Date.now()
const done = new Set<string>()
let foregroundAt: number | null = null

export function coldMark(mark: string): void {
  if (done.has(mark)) return
  done.add(mark)
  log.info(`cold ${mark} ${Date.now() - startedAt} ms`)
}

export function markForeground(): void {
  foregroundAt = Date.now()
}

export function markLive(): void {
  coldMark('live')
  if (foregroundAt === null) return
  log.info(`warm live ${Date.now() - foregroundAt} ms`)
  foregroundAt = null
}
