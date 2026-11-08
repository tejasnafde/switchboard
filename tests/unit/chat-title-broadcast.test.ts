/**
 * What every client is told when a chat's title changes. The broadcast says
 * what the chat is called now, which is what makes it safe to show in place of
 * a title a screen was opened with.
 */
import { createMigratedDb } from './helpers/test-db'
import { beforeEach, describe, expect, it } from 'vitest'
import { addProject, beginAutoTitle, createConversation, recordThreadSession } from '../../src/main/db/database'
import { broadcastConversationTitle } from '../../src/main/conversations/chat-title-broadcast'
import { AppChannels } from '../../src/shared/ipc-channels'
import { parseConversationTitledEvent, type ConversationTitledEvent } from '../../src/shared/chat-titles'

const PROJECT = '/tmp/sb-title-broadcast'
const CHAT = 'agent_1700000000002'

function host(): { emit: (channel: string, ...args: unknown[]) => void; sent: ConversationTitledEvent[] } {
  const sent: ConversationTitledEvent[] = []
  return {
    sent,
    emit: (channel, ...args) => {
      if (channel !== AppChannels.CONVERSATION_TITLED) return
      const event = parseConversationTitledEvent(args[0])
      if (event) sent.push(event)
    },
  }
}

beforeEach(() => {
  createMigratedDb()
  addProject(PROJECT, 'sb-title-broadcast')
  createConversation(CHAT, PROJECT, 'claude-code', 'Fix the sync jitter')
})

describe('broadcastConversationTitle', () => {
  it('names the chat, where the title came from, and whether one is being written', () => {
    const h = host()
    broadcastConversationTitle(h, CHAT)
    expect(h.sent).toEqual([
      { conversationId: CHAT, title: 'Fix the sync jitter', source: 'seed', pending: false },
    ])

    beginAutoTitle(CHAT, 'req-1')
    broadcastConversationTitle(h, CHAT)
    expect(h.sent[1]).toMatchObject({ pending: true })
  })

  it('names the root chat, so a rotated session id does not split it', () => {
    const rotated = '11111111-2222-3333-4444-555555555555'
    recordThreadSession(rotated, CHAT)
    const h = host()
    broadcastConversationTitle(h, rotated)
    expect(h.sent[0].conversationId).toBe(CHAT)
  })

  it('says nothing about a chat with no row', () => {
    const h = host()
    broadcastConversationTitle(h, 'agent_missing')
    expect(h.sent).toEqual([])
  })
})

describe('parseConversationTitledEvent', () => {
  it('refuses anything that does not name a chat and a title', () => {
    expect(parseConversationTitledEvent(null)).toBeNull()
    expect(parseConversationTitledEvent({ title: 'x' })).toBeNull()
    expect(parseConversationTitledEvent({ conversationId: '', title: 'x' })).toBeNull()
    expect(parseConversationTitledEvent({ conversationId: 'a' })).toBeNull()
  })

  it('reads a source it does not know as a seed, and pending only when true', () => {
    expect(parseConversationTitledEvent({ conversationId: 'a', title: 'x', source: 'model' })).toEqual({
      conversationId: 'a',
      title: 'x',
      source: 'seed',
      pending: false,
    })
    expect(parseConversationTitledEvent({ conversationId: 'a', title: 'x', source: 'user', pending: true })).toEqual({
      conversationId: 'a',
      title: 'x',
      source: 'user',
      pending: true,
    })
  })
})
