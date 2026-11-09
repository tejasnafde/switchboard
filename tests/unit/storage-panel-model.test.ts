/**
 * What Settings > Storage shows for each row: its size, whether it offers an
 * action, and what its confirm says before anything is freed.
 */
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { STORAGE_ITEMS, type StorageUsage } from '../../src/shared/storage-usage'
import {
  clearConfirmCopy,
  freedLine,
  removeConfirmCopy,
  storageRowViews,
  storageTotalLabel,
} from '../../src/renderer/components/settings/storage-panel-model'

function usage(bytes: Partial<Record<string, number | null>> = {}): StorageUsage {
  return {
    userDataPath: '/data',
    measuredAt: 0,
    items: STORAGE_ITEMS.map((item) => ({
      id: item.id,
      paths: item.folders.map((folder) => join('/data', ...folder)),
      bytes: item.id in bytes ? (bytes[item.id] ?? null) : 1024,
    })),
  }
}

describe('storageRowViews', () => {
  it('offers Clear for a cache, Remove for a download, and nothing for the database', () => {
    const byId = Object.fromEntries(storageRowViews(usage()).map((row) => [row.id, row]))
    expect(byId.ideCache?.action).toBe('clear')
    expect(byId.appCache?.action).toBe('clear')
    expect(byId.codeServer?.action).toBe('remove')
    expect(byId.whisper?.action).toBe('remove')
    expect(byId.database?.action).toBe('none')
    expect(byId.logs?.action).toBe('none')
  })

  it('disables the action of a folder that is already empty', () => {
    const rows = storageRowViews(usage({ ideCache: 0 }))
    expect(rows.find((row) => row.id === 'ideCache')?.actionEnabled).toBe(false)
    expect(rows.find((row) => row.id === 'appCache')?.actionEnabled).toBe(true)
  })

  it('says so when a folder could not be measured, and counts it as nothing', () => {
    const rows = storageRowViews(usage({ whisper: null }))
    const whisper = rows.find((row) => row.id === 'whisper')
    expect(whisper?.size).toBe('Not measured')
    expect(whisper?.actionEnabled).toBe(false)
  })

  it('keeps the catalogue order', () => {
    expect(storageRowViews(usage()).map((row) => row.id)).toEqual(STORAGE_ITEMS.map((item) => item.id))
  })
})

describe('storageTotalLabel', () => {
  it('adds every measured row', () => {
    expect(storageTotalLabel(usage())).toBe('6 KB in all')
  })

  it('leaves out a row it could not measure', () => {
    expect(storageTotalLabel(usage({ whisper: null }))).toBe('5 KB in all')
  })
})

describe('confirm copy', () => {
  const rows = storageRowViews(usage())
  const row = (id: string) => rows.find((r) => r.id === id)!

  it('promises the editor keeps its settings and extensions', () => {
    expect(clearConfirmCopy(row('ideCache')).body).toContain('settings, extensions and open files are not touched')
  })

  it('promises chats and projects are not touched by the app cache', () => {
    expect(clearConfirmCopy(row('appCache')).body).toContain('chats, settings and projects are not touched')
  })

  it('promises no size for a Clear: the row measures more than Clear empties', () => {
    for (const id of ['ideCache', 'appCache']) expect(clearConfirmCopy(row(id)).body).not.toContain('KB')
  })

  it('says a removed download is fetched again, and needs a network', () => {
    expect(removeConfirmCopy(row('codeServer')).body).toContain('downloads it again the next time you open it')
    expect(removeConfirmCopy(row('whisper')).body).toContain('needs a network connection')
  })
})

describe('freedLine', () => {
  it('names what was freed, or says there was nothing', () => {
    expect(freedLine(2048)).toBe('Freed 2 KB.')
    expect(freedLine(0)).toBe('There was nothing left to free.')
  })

  it('never calls an unmeasured saving nothing', () => {
    expect(freedLine(null)).toBe('Done. Switchboard could not measure how much that freed.')
  })
})
