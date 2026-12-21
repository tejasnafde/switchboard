import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { coalescedRefresh } from '../../src/renderer/services/coalesced-refresh'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => (resolve = r))
  return { promise, resolve }
}

describe('coalescedRefresh', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('runs once, 250 ms after the last of a burst', async () => {
    const run = vi.fn(async () => {})
    const refresh = coalescedRefresh(run)
    for (let i = 0; i < 10; i++) {
      refresh.request()
      await vi.advanceTimersByTimeAsync(50)
    }
    expect(run).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(250)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('never waits longer than the max wait under a steady stream', async () => {
    const run = vi.fn(async () => {})
    const refresh = coalescedRefresh(run, { delayMs: 250, maxWaitMs: 1000 })
    for (let i = 0; i < 12; i++) {
      refresh.request()
      await vi.advanceTimersByTimeAsync(100)
    }
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('keeps one in flight and runs once more for requests made during it', async () => {
    const gates = [deferred(), deferred()]
    let calls = 0
    const run = vi.fn(() => gates[calls++]?.promise ?? Promise.resolve())
    const refresh = coalescedRefresh(run)
    refresh.request()
    await vi.advanceTimersByTimeAsync(250)
    expect(run).toHaveBeenCalledTimes(1)
    for (let i = 0; i < 3; i++) {
      refresh.request()
      await vi.advanceTimersByTimeAsync(300)
    }
    expect(run).toHaveBeenCalledTimes(1)
    gates[0].resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(run).toHaveBeenCalledTimes(2)
    gates[1].resolve()
    await vi.advanceTimersByTimeAsync(1000)
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('starts the queued refetch after a failed one', async () => {
    const gate = deferred()
    const run = vi
      .fn()
      .mockReturnValueOnce(gate.promise.then(() => Promise.reject(new Error('x'))))
      .mockResolvedValue(undefined)
    const refresh = coalescedRefresh(run)
    refresh.request()
    await vi.advanceTimersByTimeAsync(250)
    refresh.request()
    await vi.advanceTimersByTimeAsync(250)
    gate.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('runs nothing after cancel', async () => {
    const run = vi.fn(async () => {})
    const refresh = coalescedRefresh(run)
    refresh.request()
    refresh.cancel()
    await vi.advanceTimersByTimeAsync(1000)
    refresh.request()
    await vi.advanceTimersByTimeAsync(1000)
    expect(run).not.toHaveBeenCalled()
  })
})
