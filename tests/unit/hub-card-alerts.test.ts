import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HUB_CARD_ALERT_MS, hubCardAlert } from '@shared/hub'
import { HubCardAlerts, type OpenCard } from '../../src/main/hub/hub-card-alerts'
import { waitingText } from '../../src/main/mcp/hub-tools'

function setup(parentOf: (id: string) => string | null = (id) => (id.startsWith('child') ? 'parent' : null)) {
  const open = new Set<string>()
  const alerts: Array<{ parentId: string; childId: string; card: OpenCard }> = []
  const answered: string[] = []
  const cards = new HubCardAlerts({
    parentOf,
    stillOpen: (_threadId, key) => open.has(key),
    alert: (parentId, childId, card) => alerts.push({ parentId, childId, card }),
    answered: (childId) => answered.push(childId),
  })
  const openCard = (childId: string, key: string) => {
    open.add(key)
    cards.opened(childId, childId, key, { kind: 'approval', summary: `card ${key}` })
  }
  return { cards, open, alerts, answered, openCard }
}

describe('HubCardAlerts', () => {
  beforeEach(() => vi.useFakeTimers({ now: new Date(2026, 11, 5, 14, 5) }))
  afterEach(() => vi.useRealTimers())

  it('tells the parent once, after the threshold, while the card is still open', () => {
    const { alerts, openCard } = setup()
    openCard('child-1', 'r1')
    vi.advanceTimersByTime(HUB_CARD_ALERT_MS - 1)
    expect(alerts).toHaveLength(0)
    vi.advanceTimersByTime(1)
    expect(alerts).toEqual([
      {
        parentId: 'parent',
        childId: 'child-1',
        card: expect.objectContaining({ kind: 'approval', summary: 'card r1' }),
      },
    ])
    // The same card again (a repeated event) sends nothing more.
    openCard('child-1', 'r1')
    vi.advanceTimersByTime(HUB_CARD_ALERT_MS * 3)
    expect(alerts).toHaveLength(1)
  })

  it('sends nothing for a card answered before the threshold, or one that closed without an event', () => {
    const { cards, open, alerts, openCard } = setup()
    openCard('child-1', 'r1')
    cards.closed('child-1', 'r1')
    open.delete('r1')
    openCard('child-1', 'plan')
    open.delete('plan')
    vi.advanceTimersByTime(HUB_CARD_ALERT_MS)
    expect(alerts).toHaveLength(0)
    expect(cards.waiting('child-1')).toBeNull()
  })

  it('sends a new update for a second card later', () => {
    const { cards, open, alerts, answered, openCard } = setup()
    openCard('child-1', 'r1')
    vi.advanceTimersByTime(HUB_CARD_ALERT_MS)
    cards.closed('child-1', 'r1')
    // Its update is old news once the card is answered.
    expect(answered).toEqual(['child-1'])
    open.delete('r1')
    openCard('child-1', 'r2')
    vi.advanceTimersByTime(HUB_CARD_ALERT_MS)
    expect(alerts.map((a) => a.card.summary)).toEqual(['card r1', 'card r2'])
  })

  it('ignores chats that are not open children', () => {
    const { cards, alerts, openCard } = setup()
    openCard('solo', 'r1')
    vi.advanceTimersByTime(HUB_CARD_ALERT_MS)
    expect(alerts).toHaveLength(0)
    expect(cards.waiting('solo')).toBeNull()
  })

  it('shows the oldest open card with the time it opened', () => {
    const { cards, openCard } = setup()
    openCard('child-1', 'r1')
    vi.advanceTimersByTime(60_000)
    openCard('child-1', 'r2')
    const card = cards.waiting('child-1')
    expect(card?.summary).toBe('card r1')
    expect(waitingText(card)).toEqual({
      card: 'approval',
      state: 'waiting for approval since 14:05',
      summary: 'card r1',
    })
    expect(waitingText(null)).toBeNull()
  })
})

describe('hubCardAlert', () => {
  it('names the tool and target, the question, or the plan', () => {
    expect(
      hubCardAlert({
        type: 'request.opened',
        threadId: 't',
        requestId: 'r',
        requestType: 'command',
        toolName: 'Bash',
        detail: 'npm   test\n--watch',
      }),
    ).toEqual({ kind: 'approval', summary: "Waits for the user's approval: Bash npm test --watch" })
    expect(
      hubCardAlert({
        type: 'question.asked',
        threadId: 't',
        requestId: 'q',
        questions: [{ id: 'a', header: 'h', question: 'Which DB?', options: [], multiSelect: false }],
      }),
    ).toEqual({ kind: 'question', summary: "Waits for the user's answer: Which DB?" })
    expect(
      hubCardAlert({ type: 'plan.proposed', threadId: 't', planId: 'p', planMarkdown: '\n# Plan\nstep' }).summary,
    ).toBe('Waits for the user to review its plan: # Plan')
    const long = hubCardAlert({
      type: 'request.opened',
      threadId: 't',
      requestId: 'r',
      requestType: 'command',
      toolName: 'Bash',
      detail: 'x'.repeat(500),
    }).summary
    expect(long.length).toBe(160)
  })
})
