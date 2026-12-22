/**
 * Early chat-window prefetch: 150 ms hover rest (mouse only), immediate on
 * pointer down / Ctrl+Tab, cancelled on leave, 1 s retention after leave,
 * strictly one fetch at a time, and click reuse of in-flight fetches.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  chatPrefetcher,
  createChatPrefetcher,
  HOVER_PREFETCH_DELAY_MS,
  PREFETCH_LEAVE_TTL_MS,
  sidebarPrefetchProps,
  type PrefetchedSessionResult,
} from '../../src/renderer/services/chat-prefetch'

const makeResult = (id: string): PrefetchedSessionResult => ({
  messages: [{ id: `m-${id}`, role: 'user', content: id, timestamp: 1 }],
  meta: { id },
  loadStatus: 'loaded',
})

describe('createChatPrefetcher', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('fires zero fetches when the pointer sweeps quickly across many rows', () => {
    const load = vi.fn(async (id: string) => makeResult(id))
    const prefetcher = createChatPrefetcher({ load })

    for (let i = 0; i < 40; i++) {
      prefetcher.onPointerEnter(`chat-${i}`, 'local')
      vi.advanceTimersByTime(50)
      prefetcher.onPointerLeave(`chat-${i}`)
    }
    vi.advanceTimersByTime(1000)

    expect(load).not.toHaveBeenCalled()
    expect(prefetcher.stats().started).toBe(0)
  })

  it('starts after 150 ms rest, keeps the result 1 s after leaving, then expires it', async () => {
    const load = vi.fn(async (id: string) => makeResult(id))
    const prefetcher = createChatPrefetcher({ load })

    prefetcher.onPointerEnter('chat-a', 'local')
    vi.advanceTimersByTime(HOVER_PREFETCH_DELAY_MS - 1)
    expect(load).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(load).toHaveBeenCalledTimes(1)
    await Promise.resolve()
    await Promise.resolve()

    // Leave row: result stays warm for 1 s so a click right after still hits.
    prefetcher.onPointerLeave('chat-a')
    vi.advanceTimersByTime(PREFETCH_LEAVE_TTL_MS - 50)
    const hit = prefetcher.consume('chat-a', 'local')
    expect(hit).not.toBeNull()
    expect((await hit)?.messages[0].id).toBe('m-chat-a')
    expect(prefetcher.stats().hits).toBe(1)

    // A second hover + leave past 1 s expires the cached result.
    prefetcher.onPointerEnter('chat-b', 'local')
    vi.advanceTimersByTime(HOVER_PREFETCH_DELAY_MS)
    await Promise.resolve()
    await Promise.resolve()
    prefetcher.onPointerLeave('chat-b')
    vi.advanceTimersByTime(PREFETCH_LEAVE_TTL_MS + 1)
    expect(prefetcher.consume('chat-b', 'local')).toBeNull()
  })

  it('reuses a running fetch on click (pointerDown -> click) without starting a second one', async () => {
    let resolveLoad!: (value: PrefetchedSessionResult) => void
    const load = vi.fn(
      () =>
        new Promise<PrefetchedSessionResult>((resolve) => {
          resolveLoad = resolve
        }),
    )
    const prefetcher = createChatPrefetcher({ load })

    prefetcher.onPointerDown('chat-a', 'local')
    expect(load).toHaveBeenCalledTimes(1)

    // Click lands while fetch is still in flight: must reuse the exact promise.
    const reused = prefetcher.consume('chat-a', 'local')
    expect(reused).not.toBeNull()
    expect(load).toHaveBeenCalledTimes(1)
    expect(prefetcher.stats().inFlightHits).toBe(1)

    resolveLoad(makeResult('chat-a'))
    expect((await reused)?.messages[0].id).toBe('m-chat-a')
    // Consumed fetch does not remain cached for a second consume.
    expect(prefetcher.consume('chat-a', 'local')).toBeNull()
  })

  it('runs strictly one fetch at a time and starts queued hover only if still hovered', async () => {
    const resolvers = new Map<string, (r: PrefetchedSessionResult) => void>()
    const load = vi.fn(
      (id: string) =>
        new Promise<PrefetchedSessionResult>((resolve) => {
          resolvers.set(id, resolve)
        }),
    )
    const prefetcher = createChatPrefetcher({ load })

    prefetcher.onPointerEnter('chat-1', 'local')
    vi.advanceTimersByTime(HOVER_PREFETCH_DELAY_MS)
    expect(load).toHaveBeenCalledTimes(1)
    expect(load).toHaveBeenLastCalledWith('chat-1', 'local')

    // Move to chat-2 while chat-1 is still in flight.
    prefetcher.onPointerLeave('chat-1')
    prefetcher.onPointerEnter('chat-2', 'local')
    vi.advanceTimersByTime(HOVER_PREFETCH_DELAY_MS)
    // Still only 1 concurrent fetch!
    expect(load).toHaveBeenCalledTimes(1)

    // Once chat-1 settles, chat-1 is dropped (cancelled on leave) and chat-2 starts.
    resolvers.get('chat-1')!(makeResult('chat-1'))
    await Promise.resolve()
    await Promise.resolve()
    expect(load).toHaveBeenCalledTimes(2)
    expect(load).toHaveBeenLastCalledWith('chat-2', 'local')
    expect(prefetcher.consume('chat-1', 'local')).toBeNull()
  })

  it('supports immediate keyboard-switcher prefetch and cancel on Escape/blur', async () => {
    const load = vi.fn(async (id: string) => makeResult(id))
    const prefetcher = createChatPrefetcher({ load })

    prefetcher.prefetchNow('next-chat', 'remote-1')
    expect(load).toHaveBeenCalledWith('next-chat', 'remote-1')
    await Promise.resolve()
    await Promise.resolve()

    prefetcher.cancel()
    expect(prefetcher.consume('next-chat', 'remote-1')).toBeNull()
  })

  it('ignores non-mouse hover and non-primary pointerDown via sidebarPrefetchProps', () => {
    const enterSpy = vi.spyOn(chatPrefetcher, 'onPointerEnter').mockImplementation(() => {})
    const downSpy = vi.spyOn(chatPrefetcher, 'onPointerDown').mockImplementation(() => {})
    try {
      const props = sidebarPrefetchProps({ id: 'chat-x', agentType: 'claude-code' }, 'local')
      props.onPointerEnter?.({ pointerType: 'touch' } as never)
      props.onPointerEnter?.({ pointerType: 'pen' } as never)
      expect(enterSpy).not.toHaveBeenCalled()
      props.onPointerEnter?.({ pointerType: 'mouse' } as never)
      expect(enterSpy).toHaveBeenCalledTimes(1)

      props.onPointerDown?.({ button: 2 } as never)
      expect(downSpy).not.toHaveBeenCalled()
      props.onPointerDown?.({ button: 0 } as never)
      expect(downSpy).toHaveBeenCalledTimes(1)

      // Retained worktree recovery and retired terminal rows do not prefetch.
      expect(sidebarPrefetchProps({ id: 'term', agentType: 'terminal' })).toEqual({})
      expect(
        sidebarPrefetchProps({
          id: 'rec',
          agentType: 'claude-code',
          worktreeRecovery: { cleanupDisposition: 'retained' } as never,
        }),
      ).toEqual({})
    } finally {
      enterSpy.mockRestore()
      downSpy.mockRestore()
    }
  })
})
