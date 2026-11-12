/**
 * Settings > Storage stops the embedded editor before it empties or deletes
 * the editor's files. A boot still in flight must be waited for, or it
 * finishes after the delete and starts from a binary that is gone.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/sb-ide-stop-storage-test' } }))
vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))
vi.mock('../../src/main/path-access', () => ({ assertCwdReadable: async () => {} }))
vi.mock('../../src/main/db/database', () => ({ getSetting: () => null, setSetting: () => {} }))
const binary = vi.hoisted(() => ({ resolve: (_: string | null) => {}, calls: 0 }))
vi.mock('../../src/main/ide/binary', () => ({
  ensureBinary: () => {
    binary.calls += 1
    return new Promise<string | null>((r) => (binary.resolve = r))
  },
}))

import { IdeChannels } from '../../src/shared/ipc-channels'
import { registerIdeHandlers, stopIdeServers } from '../../src/main/ipc/ide'

describe('stopIdeServers', () => {
  it('waits for a boot in flight before it returns', async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    const host = {
      handle: (ch: string, fn: (...args: unknown[]) => unknown) => handlers.set(ch, fn),
      on: () => {},
      send: () => {},
      emit: () => {},
    }
    registerIdeHandlers(host as never)
    const ensure = handlers.get(IdeChannels.ENSURE)!('/tmp/project', { skipDownload: true })
    await vi.waitFor(() => expect(binary.calls).toBe(1))
    let stopped = false
    const stop = stopIdeServers({ forget: true }).then(() => (stopped = true))
    await Promise.resolve()
    expect(stopped).toBe(false)
    binary.resolve(null)
    await stop
    expect(stopped).toBe(true)
    expect(await ensure).toEqual({ ok: false, error: 'binary-not-installed' })
  })
})
