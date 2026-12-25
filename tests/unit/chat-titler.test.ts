import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const titles = new Map<string, string>()
vi.mock('../../src/main/db/conversations', () => ({
  beginAutoTitle: (id: string) => !titles.has(id),
  beginTitleRegeneration: () => true,
  cancelAutoTitle: () => {},
  finishAutoTitle: (id: string, _request: string, title: string) => {
    titles.set(id, title)
    return true
  },
}))

import { ChatTitler, TITLE_LONG_TURN_MS } from '../../src/main/conversations/chat-titler'

const prompts: string[] = []
const titler = () =>
  new ChatTitler({
    rootId: (id) => id,
    firstTurn: () => ({ firstMessage: 'Fix the login page' }),
    chatRows: () => [],
    currentTitle: () => null,
    runners: async () => [
      {
        label: 'fake',
        run: async (prompt) => {
          prompts.push(prompt)
          return 'Fix the login page bug'
        },
      },
    ],
    settings: () => ({ enabled: true, model: 'auto' }),
    broadcast: () => {},
  })

beforeEach(() => {
  vi.useFakeTimers()
  titles.clear()
  prompts.length = 0
})
afterEach(() => vi.useRealTimers())

describe('naming a new chat', () => {
  it('names it once when its first turn ends, with or without a reply', async () => {
    const t = titler()
    t.onChatSeeded('a')
    t.onTurnEnded('a')
    await vi.advanceTimersByTimeAsync(TITLE_LONG_TURN_MS * 2)
    t.onTurnEnded('a')
    await vi.advanceTimersByTimeAsync(0)
    expect(titles.get('a')).toBe('Fix the login page bug')
    expect(prompts).toHaveLength(1)
  })

  it('does not wait for a long first turn', async () => {
    const t = titler()
    t.onChatSeeded('a')
    await vi.advanceTimersByTimeAsync(TITLE_LONG_TURN_MS - 1)
    expect(prompts).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(titles.get('a')).toBe('Fix the login page bug')
  })

  it('leaves a chat it did not seed alone, and starts nothing after stop', async () => {
    const t = titler()
    t.onTurnEnded('old')
    t.onChatSeeded('a')
    t.stop()
    await vi.advanceTimersByTimeAsync(TITLE_LONG_TURN_MS)
    expect(prompts).toHaveLength(0)
  })
})
