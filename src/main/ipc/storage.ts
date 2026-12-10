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
import type { BackendHost } from '../backend/host'
import { IDE_PARTITION, pathExists, type StorageDeps } from '../storage/storage-usage'
import { defaultSizeProbe } from '../worktree-inspect'
import { stopIdeServers } from './ide'
import { registerStorageChannels } from './storage-handlers'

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
  registerStorageChannels(host, deps)
}
