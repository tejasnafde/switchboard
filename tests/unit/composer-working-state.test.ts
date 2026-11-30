// @vitest-environment jsdom
/**
 * The composer's working state: the elapsed-time format, the per-chat turn
 * start the timer counts from, and the queued follow-ups row above the input.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import {
  forgetStoppedTurns,
  formatElapsed,
  noteTurnRunning,
  resetTurnElapsedForTests,
  watchStoppedTurns,
} from '../../src/renderer/services/turn-elapsed'
import { useAgentStore, type DesktopQueuedTurn } from '../../src/renderer/stores/agent-store'
import { useDraftStore } from '../../src/renderer/stores/draft-store'
import { QueuedFollowUps } from '../../src/renderer/components/chat/QueuedFollowUps'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => {
  resetTurnElapsedForTests()
  useAgentStore.setState({ sessions: [], activeSessionId: null })
})

describe('formatElapsed', () => {
  it('reads m:ss under an hour and h:mm:ss from an hour', () => {
    expect(formatElapsed(0)).toBe('0:00')
    expect(formatElapsed(999)).toBe('0:00')
    expect(formatElapsed(12_000)).toBe('0:12')
    expect(formatElapsed(107_000)).toBe('1:47')
    expect(formatElapsed(59 * 60_000 + 59_000)).toBe('59:59')
    expect(formatElapsed(3_600_000)).toBe('1:00:00')
    expect(formatElapsed(3_600_000 + 5 * 60_000 + 7_000)).toBe('1:05:07')
  })

  it('reads a negative span as zero', () => {
    expect(formatElapsed(-5000)).toBe('0:00')
  })
})

describe('turn start tracking', () => {
  it('keeps the first start while the chat runs and drops it when it stops', () => {
    expect(noteTurnRunning('a', true, 1000)).toBe(1000)
    // A later render (or a switch back to the chat) keeps the start.
    expect(noteTurnRunning('a', true, 5000)).toBe(1000)
    expect(noteTurnRunning('a', false, 6000)).toBeNull()
    expect(noteTurnRunning('a', true, 9000)).toBe(9000)
  })

  it('tracks each chat on its own', () => {
    noteTurnRunning('a', true, 1000)
    expect(noteTurnRunning('b', true, 2000)).toBe(2000)
    forgetStoppedTurns((id) => id === 'b')
    expect(noteTurnRunning('a', true, 3000)).toBe(3000)
    expect(noteTurnRunning('b', true, 4000)).toBe(2000)
  })

  it('drops a chat that stops while it is not on screen', () => {
    watchStoppedTurns()
    useAgentStore.setState({ sessions: [session('a', 'running')] })
    noteTurnRunning('a', true, 1000)
    act(() => useAgentStore.setState({ sessions: [session('a', 'idle')] }))
    expect(noteTurnRunning('a', true, 8000)).toBe(8000)
  })
})

describe('queued follow-ups row', () => {
  it('lists nothing without queued messages', () => {
    useAgentStore.setState({ sessions: [session('s', 'running')] })
    const { container, unmount } = render('claude-code')
    expect(container.querySelector('[data-queued-follow-ups]')).toBeNull()
    unmount()
  })

  it('shows chips oldest first, three at most, with Send now only where it can steer', () => {
    useAgentStore.setState({
      sessions: [
        session('s', 'running', {
          m4: queued('fourth', 4),
          m2: queued('second', 2),
          m1: queued('first line\nsecond line', 1),
          m3: queued('third', 3, { local: true }),
        }),
      ],
    })
    const { container, unmount } = render('claude-code')
    const row = container.querySelector('[data-queued-follow-ups]')!
    const chips = [...row.querySelectorAll('[data-queued-chip]')]
    expect(chips.map((c) => c.getAttribute('data-queued-chip'))).toEqual(['m1', 'm2', 'm3'])
    expect(row.textContent).toContain('Queued')
    expect(row.textContent).toContain('first line')
    expect(row.textContent).not.toContain('second line')
    expect(row.textContent).toContain('+1')
    // A local entry has no Send now; every chip can be taken back.
    expect(chips[0].querySelector('[aria-label="Send now"]')).not.toBeNull()
    expect(chips[2].querySelector('[aria-label="Send now"]')).toBeNull()
    expect(row.querySelectorAll('[aria-label="Take back"]')).toHaveLength(3)
    unmount()

    const acp = render('opencode')
    expect(acp.container.querySelector('[aria-label="Send now"]')).toBeNull()
    acp.unmount()
  })

  it('labels a held or failed queue', () => {
    useAgentStore.setState({ sessions: [session('s', 'idle', { m1: queued('x', 1, { held: true }) })] })
    let view = render('claude-code')
    expect(view.container.textContent).toMatch(/^Held/)
    expect(view.container.querySelector('[aria-label="Send now"]')).toBeNull()
    view.unmount()

    useAgentStore.setState({ sessions: [session('s', 'idle', { m1: queued('x', 1, { failed: 'boom' }) })] })
    view = render('claude-code')
    expect(view.container.textContent).toMatch(/^Not sent/)
    view.unmount()
  })

  it('takes a message back into the composer and steers one in', async () => {
    useAgentStore.setState({ sessions: [session('s', 'running', { m1: queued('do this too', 1) })] })
    const cancelQueuedTurn = vi.fn(async () => ({ ok: true, turn: { text: 'do this too' } }))
    const promoteQueuedTurn = vi.fn(async () => ({ ok: true, turn: { text: 'do this too' } }))
    ;(window as unknown as { api: unknown }).api = { provider: { cancelQueuedTurn, promoteQueuedTurn } }
    const appendDraft = vi.spyOn(useDraftStore.getState(), 'appendDraft')
    const { container, unmount } = render('claude-code')

    await act(async () => {
      ;(container.querySelector('[aria-label="Send now"]') as HTMLButtonElement).click()
    })
    expect(promoteQueuedTurn).toHaveBeenCalledWith('s', 'm1')

    await act(async () => {
      ;(container.querySelector('[aria-label="Take back"]') as HTMLButtonElement).click()
    })
    expect(cancelQueuedTurn).toHaveBeenCalledWith('s', 'm1')
    expect(appendDraft).toHaveBeenCalledWith('s', 'do this too')
    unmount()
  })
})

function render(provider: string) {
  const container = document.createElement('div')
  const root = createRoot(container)
  act(() => root.render(createElement(QueuedFollowUps, { sessionId: 's', provider })))
  return { container, unmount: () => act(() => root.unmount()) }
}

function queued(text: string, queuedAt: number, extra: Partial<DesktopQueuedTurn> = {}): DesktopQueuedTurn {
  return { threadId: 's', messageId: text, text, queuedAt, ...extra } as DesktopQueuedTurn
}

function session(id: string, status: string, queuedTurns?: Record<string, DesktopQueuedTurn>) {
  return { id, status, queuedTurns } as unknown as ReturnType<typeof useAgentStore.getState>['sessions'][number]
}
