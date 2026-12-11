import { describe, expect, it } from 'vitest'
import cases from '../fixtures/result-copy-cases.json'
import {
  formatHubStartText,
  hubStartSummary,
  hubToolResultLine,
  parseHubStartText,
  userCopy,
} from '../../src/shared/result-copy'

describe('userCopy', () => {
  for (const c of cases.userCopy) {
    it(c.id, () => {
      expect(userCopy(c.input)).toBe(c.expected)
    })
  }

  it('is idempotent', () => {
    for (const c of cases.userCopy) expect(userCopy(userCopy(c.input))).toBe(userCopy(c.input))
  })
})

describe('hubToolResultLine', () => {
  for (const c of cases.hubToolResultLine) {
    it(c.id, () => {
      expect(hubToolResultLine(c.toolName, c.output, c.isError)).toEqual(c.expected)
    })
  }
})

describe('start_children text', () => {
  it('round-trips through the parser', () => {
    const children = [
      { childId: 'agent_1_a', title: 'Fix: the login' },
      { childId: 'agent_2_b', title: 'Remote', machine: 'demo-vm-1', problem: 'Offline.' },
    ]
    const text = formatHubStartText(children, ['Ask the user before you merge.'])
    expect(parseHubStartText(text)).toEqual(children)
  })

  it('is not a start text without its heading', () => {
    expect(parseHubStartText('- A: agent_1_a')).toBeNull()
  })

  it('names three children and counts the rest', () => {
    expect(hubStartSummary([{ title: 'A' }])).toBe('Started 1 child chat: A')
    expect(hubStartSummary([{ title: 'A' }, { title: 'B' }])).toBe('Started 2 child chats: A, B')
  })
})
