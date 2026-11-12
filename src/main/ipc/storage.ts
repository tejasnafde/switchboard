/**
 * Settings > Storage IPC: how big the user data folder is, and the two
 * actions that make it smaller.
 *
 * The handlers take an item id from `STORAGE_ITEMS`, never a path, so this
 * channel cannot be pointed at a folder of the user's own. Clearing empties
 * an Electron session's caches; removing deletes a download the feature
 * fetches again. The database folder is in the list to be measured and is
 * accepted by neither action.
 */
import { app, session } from 'electron'
import { rm } from 'node:fs/promises'
import { StorageChannels } from '@shared/ipc-channels'
import {
  isClearableStorageId,
  isRemovableStorageId,
  type StorageActionResult,
  type StorageUsage,
} from '@shared/storage-usage'
import type { BackendHost } from '../backend/host'
import { createMainLogger } from '../logger'
import {
  clearStorageCache,
  IDE_PARTITION,
  pathExists,
  removeStorageFeature,
  serialMeasure,
  type StorageDeps,
} from '../storage/storage-usage'
import { defaultSizeProbe } from '../worktree-inspect'
import { stopIdeServers } from './ide'

const log = createMainLogger('ipc:storage')

const BAD_ITEM: StorageActionResult = { ok: false, error: 'That is not something Switchboard can free here.' }

export function defaultStorageDeps(): StorageDeps {
  return {
    userDataPath: () => app.getPath('userData'),
    size: defaultSizeProbe,
    now: Date.now,
    clearSessionCache: async (id) => {
      const target = id === 'ideCache' ? session.fromPartition(IDE_PARTITION) : session.defaultSession
      await target.clearCache()
      await target.clearCodeCaches({})
      // Cache storages only. Cookies, localStorage, IndexedDB and service
      // workers hold the editor's own settings and sign-in, never ours to drop.
      await target.clearStorageData({ storages: ['cachestorage', 'shadercache'] })
    },
    stopIde: stopIdeServers,
    remove: (path) => rm(path, { recursive: true, force: true }),
    exists: pathExists,
  }
}

export function registerStorageHandlers(host: BackendHost, deps: StorageDeps = defaultStorageDeps()): void {
  const measure = serialMeasure(deps)
  host.handle(StorageChannels.USAGE, async (): Promise<StorageUsage> => {
    const usage = await measure()
    log.debug('measured', { items: usage.items.length })
    return usage
  })

  host.handle(StorageChannels.CLEAR_CACHE, async (id: unknown): Promise<StorageActionResult> => {
    if (!isClearableStorageId(id)) return BAD_ITEM
    return clearStorageCache(deps, id)
  })

  host.handle(StorageChannels.REMOVE_FEATURE, async (id: unknown): Promise<StorageActionResult> => {
    if (!isRemovableStorageId(id)) return BAD_ITEM
    return removeStorageFeature(deps, id)
  })
}
