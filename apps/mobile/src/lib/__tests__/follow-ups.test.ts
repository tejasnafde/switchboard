import type { FeedItem } from '@shared/client/feed-types'
import { draftWithFollowUp, followUpMessageId } from '../follow-ups'

const user = (id: string): FeedItem => ({ kind: 'user', id, text: 'hi', at: 0 })
const reply = (id: string, extra: Partial<Extract<FeedItem, { kind: 'text' }>> = {}): FeedItem => ({
  kind: 'text',
  id,
  text: 'ok',
  stream: 'assistant',
  done: true,
  ...extra,
})

describe('followUpMessageId', () => {
  it('picks the newest finished assistant reply', () => {
    expect(followUpMessageId([user('u1'), reply('a1'), reply('a2')])).toBe('a2')
  })

  it('shows nothing once a user message follows the reply', () => {
    expect(followUpMessageId([reply('a1'), user('u2')])).toBeUndefined()
  })

  it('skips reasoning, plan and subagent text to reach the reply', () => {
    const items = [
      reply('a1'),
      reply('r1', { stream: 'reasoning' }),
      reply('p1', { stream: 'plan' }),
      reply('s1', { parentToolCallId: 'tool-1' }),
    ]
    expect(followUpMessageId(items)).toBe('a1')
  })

  it('waits while the newest reply is still streaming', () => {
    expect(followUpMessageId([reply('a1'), reply('a2', { done: false })])).toBeUndefined()
  })

  it('is empty for a chat with no reply', () => {
    expect(followUpMessageId([])).toBeUndefined()
    expect(followUpMessageId([user('u1')])).toBeUndefined()
  })
})

describe('draftWithFollowUp', () => {
  it('fills an empty draft with the prompt', () => {
    expect(draftWithFollowUp('', 'Walk me through it.')).toBe('Walk me through it.')
    expect(draftWithFollowUp('  \n', 'Walk me through it.')).toBe('Walk me through it.')
  })

  it('appends after a blank line', () => {
    expect(draftWithFollowUp('First thought\n', 'Walk me through it.')).toBe('First thought\n\nWalk me through it.')
  })
})
