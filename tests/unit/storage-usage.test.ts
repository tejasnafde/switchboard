/**
 * Settings > Storage, backend rules: measure every catalogued folder, free a
 * cache without touching stored data, and remove only a download the feature
 * fetches again.
 *
 * Every dependency is injected, so no Electron session and no real folder is
 * needed. What matters here is that the actions reach the session caches and
 * never the database folder.
 */
import { join, sep } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { STORAGE_ITEMS, type ClearableStorageId } from '../../src/shared/storage-usage'
import {
  clearStorageCache,
  itemPaths,
  measureStorage,
  removeStorageFeature,
  serialMeasure,
  type StorageDeps,
} from '../../src/main/storage/storage-usage'

// join, not a template, so the expected paths use this platform's separator.
const USER_DATA = join('/tmp', 'sb-storage-test')
const under = (...segments: string[]) => join(USER_DATA, ...segments)

function deps(
  over: Partial<StorageDeps> = {},
): StorageDeps & { cleared: ClearableStorageId[]; removed: string[]; ideStops: number } {
  const cleared: ClearableStorageId[] = []
  const removed: string[] = []
  const counts = { ideStops: 0 }
  return {
    userDataPath: () => USER_DATA,
    size: async () => 1024,
    now: () => 1_700_000_000_000,
    clearSessionCache: async (id) => {
      cleared.push(id)
    },
    stopIde: async () => {
      counts.ideStops += 1
    },
    remove: async (path) => {
      removed.push(path)
    },
    exists: async () => true,
    cleared,
    removed,
    get ideStops() {
      return counts.ideStops
    },
    ...over,
  }
}

describe('measureStorage', () => {
  it('measures every catalogued folder under the user data dir', async () => {
    const usage = await measureStorage(deps())
    expect(usage.items.map((i) => i.id)).toEqual(STORAGE_ITEMS.map((i) => i.id))
    expect(usage.userDataPath).toBe(USER_DATA)
    for (const item of usage.items) for (const p of item.paths) expect(p.startsWith(USER_DATA + sep)).toBe(true)
    // 1 KiB per folder, and a row may measure several.
    const expected = STORAGE_ITEMS.map((spec) => spec.folders.length * 1024)
    expect(usage.items.map((i) => i.bytes)).toEqual(expected)
  })

  it('reads a folder that is not there as nothing, without probing it', async () => {
    let probes = 0
    const usage = await measureStorage(
      deps({
        exists: async () => false,
        size: async () => {
          probes += 1
          return 7
        },
      }),
    )
    expect(probes).toBe(0)
    expect(usage.items.every((i) => i.bytes === 0)).toBe(true)
  })

  it('reports a folder it could not measure as unknown, and keeps measuring the rest', async () => {
    const usage = await measureStorage(
      deps({
        size: async (path) => {
          if (path.endsWith('code-server')) throw new Error('du died')
          return 50
        },
      }),
    )
    expect(usage.items.find((i) => i.id === 'codeServer')?.bytes).toBeNull()
    expect(usage.items.find((i) => i.id === 'database')?.bytes).toBe(50)
  })
})

describe('serialMeasure', () => {
  it('runs one scan at a time, and a call during a scan gets a fresh one after it', async () => {
    let active = 0
    let maxActive = 0
    let scans = 0
    let release: () => void = () => {}
    let held = false
    const d = deps({
      size: async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        if (!held) {
          held = true
          await new Promise<void>((r) => (release = r))
        }
        active -= 1
        return 1
      },
      now: () => ++scans,
    })
    const measure = serialMeasure(d)
    const first = measure()
    await vi.waitFor(() => expect(held).toBe(true))
    // Two refreshes that arrive during the first scan share the next one.
    const second = measure()
    const third = measure()
    release()
    const [a, b, c] = await Promise.all([first, second, third])
    expect(maxActive).toBe(1)
    expect(a.measuredAt).toBe(1)
    expect(b.measuredAt).toBe(2)
    expect(c).toBe(b)
  })
})

describe('clearStorageCache', () => {
  it('clears the named session and reports what that freed', async () => {
    // Six cache folders before, six after: 6 x 4096 down to 6 x 96.
    let call = 0
    const d = deps({
      size: async () => {
        call += 1
        return call <= 6 ? 4096 : 96
      },
    })
    const result = await clearStorageCache(d, 'ideCache')
    expect(result).toEqual({ ok: true, freedBytes: 6 * 4000 })
    expect(d.cleared).toEqual(['ideCache'])
    expect(d.removed).toEqual([])
  })

  it('measures only what it empties, not the editor settings beside them', async () => {
    const measured: string[] = []
    const d = deps({
      size: async (path) => {
        measured.push(path)
        return 10
      },
    })
    await clearStorageCache(d, 'ideCache')
    expect(measured).not.toContain(under('Partitions', 'ide'))
    expect(measured).toContain(under('Partitions', 'ide', 'Cache'))
  })

  it('leaves the saving unknown when a folder could not be measured', async () => {
    const d = deps({
      size: async () => {
        throw new Error('du died')
      },
    })
    expect(await clearStorageCache(d, 'appCache')).toEqual({ ok: true, freedBytes: null })
  })

  it('never deletes a folder: a cache is emptied through its session', async () => {
    const d = deps()
    await clearStorageCache(d, 'appCache')
    expect(d.removed).toEqual([])
  })

  it('stops every editor before it empties the editor partition', async () => {
    const d = deps()
    await clearStorageCache(d, 'ideCache')
    expect(d.ideStops).toBe(1)
  })

  it('leaves the editor alone when it clears the app cache', async () => {
    const d = deps()
    expect((await clearStorageCache(d, 'appCache')).ok).toBe(true)
    expect(d.ideStops).toBe(0)
  })

  it('answers a session that threw with its message rather than a success', async () => {
    const d = deps({
      clearSessionCache: async () => {
        throw new Error('session gone')
      },
    })
    expect(await clearStorageCache(d, 'appCache')).toEqual({ ok: false, error: 'session gone' })
  })
})

describe('removeStorageFeature', () => {
  it('deletes the download folder and reports its size as freed', async () => {
    const d = deps({ size: async () => 8192 })
    expect(await removeStorageFeature(d, 'whisper')).toEqual({ ok: true, freedBytes: 8192 })
    expect(d.removed).toEqual([under('whisper')])
  })

  it('stops the editor before it deletes the editor download', async () => {
    const d = deps()
    expect((await removeStorageFeature(d, 'codeServer')).ok).toBe(true)
    expect(d.ideStops).toBe(1)
    expect(d.removed).toEqual([under('code-server')])
  })

  it('waits for the editor to stop and forgets it before any file goes', async () => {
    const order: string[] = []
    const d = deps({
      stopIde: async (opts) => {
        await Promise.resolve()
        order.push(`stop forget=${opts.forget}`)
      },
      remove: async (path) => {
        order.push(`remove ${path}`)
      },
    })
    await removeStorageFeature(d, 'codeServer')
    expect(order).toEqual(['stop forget=true', `remove ${under('code-server')}`])
  })

  it('leaves the editor alone when it removes the dictation download', async () => {
    const d = deps()
    await removeStorageFeature(d, 'whisper')
    expect(d.ideStops).toBe(0)
  })

  it('never names the database folder, whichever action runs', async () => {
    const database = STORAGE_ITEMS.find((i) => i.id === 'database')!
    const [dbPath] = itemPaths(USER_DATA, database)
    const d = deps()
    await clearStorageCache(d, 'ideCache')
    await clearStorageCache(d, 'appCache')
    await removeStorageFeature(d, 'codeServer')
    await removeStorageFeature(d, 'whisper')
    expect(d.removed).not.toContain(dbPath)
    expect(d.removed.every((p) => !p.startsWith(dbPath))).toBe(true)
  })
})
