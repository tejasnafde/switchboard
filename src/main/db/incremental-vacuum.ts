/**
 * Gives freed pages back to the disk in small slices. Only a database that a
 * reclaim wrote is in `auto_vacuum = INCREMENTAL` mode; any other is left alone.
 */
import type Database from 'better-sqlite3'
import { createMainLogger } from '../logger'

const log = createMainLogger('db:vacuum')

const INCREMENTAL = 2
/** Start above 16 MB free and stop at 4 MB, so ordinary churn reuses pages instead of moving them. */
const START_ABOVE_PAGES = 4096
const KEEP_PAGES = 1024
/** Each page moved off the end of the file is a read and a write: 256 took 12 ms on a 1.2 GB file, 37 at worst. */
const SLICE_PAGES = 256
const BETWEEN_SLICES_MS = 50
const CHECK_EVERY_MS = 10 * 60_000

/** Frees at most `SLICE_PAGES`. Returns whether more is left to free. */
export function vacuumSlice(db: Database.Database, keepPages = KEEP_PAGES): boolean {
  const before = Number(db.pragma('freelist_count', { simple: true }))
  if (before <= keepPages) return false
  db.pragma(`incremental_vacuum(${Math.min(SLICE_PAGES, before - keepPages)})`)
  const after = Number(db.pragma('freelist_count', { simple: true }))
  return after < before && after > keepPages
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
      if (Number(db.pragma('auto_vacuum', { simple: true })) === INCREMENTAL) {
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
