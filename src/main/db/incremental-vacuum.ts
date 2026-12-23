/**
 * Gives freed pages back to the disk in small slices. Only a database that a
 * reclaim wrote is in `auto_vacuum = INCREMENTAL` mode; any other is left alone.
 */
import type Database from 'better-sqlite3'
import { createMainLogger } from '../logger'
import { INCREMENTAL_VACUUM } from './column-codec'

const log = createMainLogger('db:vacuum')

/** Start above 16 MB free and stop at 4 MB, so ordinary churn reuses pages instead of moving them. */
const START_ABOVE_PAGES = 4096
const KEEP_PAGES = 1024
/**
 * A slice stops by time, not by pages: with many free pages SQLite searches
 * their whole list for each page it moves, so the same pages can take long.
 * On a 1.2 GB file a slice took 8 ms, and 44 at worst (147,000 free pages).
 */
const SLICE_MS = 8
const STEP_PAGES = 4
const BETWEEN_SLICES_MS = 50
const CHECK_EVERY_MS = 10 * 60_000

/** Frees pages for about `SLICE_MS`. Returns whether more is left to free. */
export function vacuumSlice(db: Database.Database, keepPages = KEEP_PAGES): boolean {
  const freePages = () => Number(db.pragma('freelist_count', { simple: true }))
  const end = performance.now() + SLICE_MS
  let free = freePages()
  while (free > keepPages) {
    db.pragma(`incremental_vacuum(${Math.min(STEP_PAGES, free - keepPages)})`)
    const left = freePages()
    // Nothing moved: another connection reads the file, or the pages cannot go.
    if (left >= free) return false
    free = left
    if (performance.now() >= end) break
  }
  return free > keepPages
}

let timer: ReturnType<typeof setTimeout> | null = null

export function stopIncrementalVacuum(): void {
  if (timer) clearTimeout(timer)
  timer = null
}

/** Checks now and every ten minutes until `stopIncrementalVacuum` (which `closeDb` calls). */
export function startIncrementalVacuum(getDb: () => Database.Database, onCheck?: () => void): void {
  stopIncrementalVacuum()
  let freeing = false
  const step = (): void => {
    let next = CHECK_EVERY_MS
    try {
      const db = getDb()
      if (!freeing) onCheck?.()
      if (Number(db.pragma('auto_vacuum', { simple: true })) === INCREMENTAL_VACUUM) {
        const free = Number(db.pragma('freelist_count', { simple: true }))
        if (freeing || free > START_ABOVE_PAGES) {
          if (!freeing) log.info('returning freed pages to the disk', { pages: free })
          freeing = vacuumSlice(db)
          if (freeing) next = BETWEEN_SLICES_MS
        }
      }
    } catch (err) {
      freeing = false
      log.warn('incremental vacuum failed, trying again later', err)
    }
    timer = setTimeout(step, next)
    timer.unref?.()
  }
  timer = setTimeout(step, BETWEEN_SLICES_MS)
  timer.unref?.()
}
