/**
 * Settings > Storage, backend side: measure the user data folder, empty a
 * cache, remove a downloaded feature.
 *
 * Every path is built here from `STORAGE_ITEMS` and the user data folder, so
 * a client names an item, never a path. Measuring runs in the main process,
 * one folder at a time through the app's own size probe, so a 1 GB folder
 * never blocks a window. Nothing here ever touches the database folder.
 */
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  STORAGE_ITEMS,
  storageItemSpec,
  type ClearableStorageId,
  type RemovableStorageId,
  type StorageActionResult,
  type StorageItemSpec,
  type StorageItemUsage,
  type StorageUsage,
} from '@shared/storage-usage'
import type { SizeProbe } from '../worktree-inspect'
import { createMainLogger } from '../logger'

const log = createMainLogger('storage:usage')

/** The partition the embedded editor's webview runs in (`IdePane`). */
export const IDE_PARTITION = 'persist:ide'

export interface StorageDeps {
  userDataPath: () => string
  size: SizeProbe
  now: () => number
  /** Empty a partition's HTTP cache and its cache-only storage. */
  clearSessionCache: (id: ClearableStorageId) => Promise<void>
  /**
   * Stop every embedded editor, so nothing reads the partition while it is
   * emptied. `forget` also drops the started runtime, whose binary is about
   * to be deleted.
   */
  stopIde: (opts: { forget: boolean }) => Promise<void>
  remove: (path: string) => Promise<void>
  exists: (path: string) => Promise<boolean>
}

export function itemPaths(userDataPath: string, spec: StorageItemSpec): string[] {
  return spec.folders.map((folder) => join(userDataPath, ...folder))
}

function clearedPaths(userDataPath: string, spec: StorageItemSpec): string[] {
  return (spec.clearedFolders ?? spec.folders).map((folder) => join(userDataPath, ...folder))
}

/** A folder that was never made is the normal case here, not a failure. */
export async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/** Measure every catalogued folder. A folder that is not there is 0, not an error. */
export async function measureStorage(deps: StorageDeps): Promise<StorageUsage> {
  const userDataPath = deps.userDataPath()
  const items: StorageItemUsage[] = []
  for (const spec of STORAGE_ITEMS) {
    const paths = itemPaths(userDataPath, spec)
    items.push({ id: spec.id, paths, bytes: await measureAll(deps, paths) })
  }
  return { userDataPath, measuredAt: deps.now(), items }
}

/**
 * `measureStorage` with one scan at a time. A call that arrives during a scan
 * waits for it and then gets a fresh scan, so a refresh after a clear never
 * reuses a result measured before the clear. Calls that wait together share
 * that one scan.
 */
export function serialMeasure(deps: StorageDeps): () => Promise<StorageUsage> {
  let running: Promise<StorageUsage> | null = null
  let queued: Promise<StorageUsage> | null = null
  const measure = (): Promise<StorageUsage> => {
    if (!running) {
      running = measureStorage(deps).finally(() => {
        running = null
      })
      return running
    }
    queued ??= running
      .catch(() => null)
      .then(() => {
        queued = null
        return measure()
      })
    return queued
  }
  return measure
}

/** The total of several folders, or null when any one of them could not be read. */
async function measureAll(deps: StorageDeps, paths: readonly string[]): Promise<number | null> {
  let total = 0
  for (const path of paths) {
    const bytes = await measureOne(deps, path)
    if (bytes === null) return null
    total += bytes
  }
  return total
}

async function measureOne(deps: StorageDeps, path: string): Promise<number | null> {
  if (!(await deps.exists(path))) return 0
  try {
    return await deps.size(path)
  } catch (err) {
    log.warn(`could not measure ${path}: ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
}

/**
 * Empty one cache. Every embedded editor is stopped first: dropping the cache
 * under a live workbench is what leaves a half-loaded page, and the editor
 * starts again the next time it is opened.
 */
export async function clearStorageCache(deps: StorageDeps, id: ClearableStorageId): Promise<StorageActionResult> {
  const spec = storageItemSpec(id)!
  const paths = clearedPaths(deps.userDataPath(), spec)
  const before = await measureAll(deps, paths)
  try {
    if (id === 'ideCache') await deps.stopIde({ forget: false })
    await deps.clearSessionCache(id)
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    log.warn(`clearing ${id} failed: ${error}`)
    return { ok: false, error }
  }
  const after = await measureAll(deps, paths)
  // A measure that failed on either side leaves the saving unknown, not zero.
  const freedBytes = before === null || after === null ? null : Math.max(0, before - after)
  log.info('cache cleared', { id, freedBytes })
  return { ok: true, freedBytes }
}

/**
 * Delete a downloaded feature. Only a feature that fetches its own files
 * again is listed, so the next use downloads it rather than failing.
 */
export async function removeStorageFeature(deps: StorageDeps, id: RemovableStorageId): Promise<StorageActionResult> {
  const spec = storageItemSpec(id)!
  const paths = itemPaths(deps.userDataPath(), spec)
  const before = await measureAll(deps, paths)
  try {
    // The editor's own files: stop it first, or the running one keeps the
    // folder it was started from open and starts no download of its own.
    // Forget it too, so the next open resolves the binary again.
    if (id === 'codeServer') await deps.stopIde({ forget: true })
    for (const path of paths) await deps.remove(path)
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    log.warn(`removing ${id} failed: ${error}`)
    return { ok: false, error }
  }
  log.info('downloaded feature removed', { id, freedBytes: before })
  return { ok: true, freedBytes: before }
}
