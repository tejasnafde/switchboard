/**
 * A remote chat's Snooze menu offers that machine's presets (the ones its
 * phones see), read when first needed and kept current by its broadcast.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { DEFAULT_SNOOZE_PRESETS } from '@shared/chat-snooze'

const remotePresets = [{ label: 'Five', kind: 'duration', minutes: 5 }]
const localPresets = [{ label: 'Ninety', kind: 'duration', minutes: 90 }]

describe('snooze presets per machine', () => {
  let listener: ((machineId: string, event: { presets: unknown }) => void) | null = null
  const getSnoozePresets = vi.fn(async (machineId = 'local') => (machineId === 'local' ? localPresets : remotePresets))

  beforeEach(() => {
    vi.resetModules()
    listener = null
    getSnoozePresets.mockClear()
    ;(globalThis as { window?: unknown }).window = {
      api: {
        app: {
          getSnoozePresets,
          onSnoozePresetsChanged: (cb: (event: { presets: unknown; machineId: string }) => void) => {
            listener = (machineId, event) => cb({ ...event, machineId })
            return () => {}
          },
        },
      },
    }
  })
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window
  })

  it("reads a remote machine's presets on first use and serves them after", async () => {
    const store = await import('../../src/renderer/stores/snooze-presets-store')
    const stop = store.startSnoozePresetsSync()
    await vi.waitFor(() => expect(store.snoozePresets()).not.toEqual(DEFAULT_SNOOZE_PRESETS))
    // Until the remote answers, its menu shows this Mac's presets.
    expect(store.snoozePresets('vm')).toEqual(store.snoozePresets())
    expect(getSnoozePresets).toHaveBeenCalledWith('vm')
    await vi.waitFor(() => expect(store.snoozePresets('vm')).not.toEqual(store.snoozePresets()))
    expect(store.snoozePresets('vm')[0]).toMatchObject({ minutes: 5 })
    stop()
  })

  it("applies a remote's broadcast to that machine only", async () => {
    const store = await import('../../src/renderer/stores/snooze-presets-store')
    const stop = store.startSnoozePresetsSync()
    await vi.waitFor(() => expect(store.snoozePresets()[0]).toMatchObject({ minutes: 90 }))
    listener?.('vm', { presets: [{ label: 'Fifteen', kind: 'duration', minutes: 15 }] })
    expect(store.snoozePresets('vm')[0]).toMatchObject({ minutes: 15 })
    expect(store.snoozePresets()[0]).toMatchObject({ minutes: 90 })
    stop()
  })
})
