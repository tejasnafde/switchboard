/**
 * `hub.children-changed` is coalesced per parent, trailing edge: a working
 * parent fires it many times a second, and every client re-reads its view for
 * each one. The last change must always go out, or a client holds a stale view.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { HubChangeCoalescer } from '../../src/main/hub/hub-change-coalescer'
import { HUB_CHANGED_COALESCE_MS } from '../../src/shared/hub'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('HubChangeCoalescer', () => {
  it('sends one change per parent for a burst, after the window', () => {
    const sent: string[] = []
    const c = new HubChangeCoalescer((id) => sent.push(id))
    for (let i = 0; i < 50; i++) c.changed('parent-1')
    expect(sent).toEqual([])
    vi.advanceTimersByTime(HUB_CHANGED_COALESCE_MS)
    expect(sent).toEqual(['parent-1'])
  })

  it('sends the last change of a window, never only the first', () => {
    const sent: string[] = []
    const c = new HubChangeCoalescer((id) => sent.push(id))
    c.changed('parent-1')
    vi.advanceTimersByTime(HUB_CHANGED_COALESCE_MS - 1)
    c.changed('parent-1')
    expect(sent).toEqual([])
    vi.advanceTimersByTime(1)
    expect(sent).toEqual(['parent-1'])
  })

  it('keeps each parent, and opens a new window after a flush', () => {
    const sent: string[] = []
    const c = new HubChangeCoalescer((id) => sent.push(id))
    c.changed('parent-1')
    c.changed('parent-2')
    c.changed('parent-1')
    vi.advanceTimersByTime(HUB_CHANGED_COALESCE_MS)
    expect(sent).toEqual(['parent-1', 'parent-2'])
    c.changed('parent-1')
    vi.advanceTimersByTime(HUB_CHANGED_COALESCE_MS)
    expect(sent).toEqual(['parent-1', 'parent-2', 'parent-1'])
  })

  it('drops what waits when it is disposed', () => {
    const sent: string[] = []
    const c = new HubChangeCoalescer((id) => sent.push(id))
    c.changed('parent-1')
    c.dispose()
    vi.advanceTimersByTime(HUB_CHANGED_COALESCE_MS * 4)
    expect(sent).toEqual([])
  })
})
