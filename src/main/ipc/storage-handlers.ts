/**
 * The Settings > Storage channels, with the host's own deps: Electron's on the
 * desktop (`storage.ts`), plain Node's on the headless server
 * (`headless-handlers.ts`). No Electron import, so the server can load it.
 */
import { StorageChannels } from '@shared/ipc-channels'
import {
  isClearableStorageId,
  isRemovableStorageId,
  type StorageActionResult,
  type StorageUsage,
} from '@shared/storage-usage'
import type { BackendHost } from '../backend/host'
import { createMainLogger } from '../logger'
import { clearStorageCache, removeStorageFeature, serialMeasure, type StorageDeps } from '../storage/storage-usage'

const log = createMainLogger('ipc:storage')

const BAD_ITEM: StorageActionResult = { ok: false, error: 'That is not something Switchboard can free here.' }

export function registerStorageChannels(host: BackendHost, deps: StorageDeps): void {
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
