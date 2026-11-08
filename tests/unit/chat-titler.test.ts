/**
 * Naming a new chat from its first turn, over the real schema: the claim, the
 * rename that beats a late result, and the chat that keeps its seed.
 */
import { createMigratedDb } from './helpers/test-db'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  addProject,
  createConversation,
  getConversationTitleState,
  updateConversationTitle,
} from '../../src/main/db/database'
import { ChatTitler, type ChatTitlerDeps } from '../../src/main/conversations/chat-titler'
import type { TitleRunner } from '../../src/main/conversations/title-attempts'

const PROJECT = '/tmp/sb-titler'
const CHAT = 'agent_1700000000001'

function titler(overrides: Partial<ChatTitlerDeps> = {}): { titler: ChatTitler; broadcasts: string[] } {
  const broadcasts: string[] = []
  const deps: ChatTitlerDeps = {
    firstTurn: () => ({ firstMessage: 'the scheduler drops a job when two fire at once', firstReply: 'Looking.' }),
    runners: async () => [runner('Fix the sync jitter')],
    settings: () => ({ enabled: true, model: 'auto' }),
    broadcast: (chatId) => broadcasts.push(chatId),
    wait: async () => undefined,
    ...overrides,
  }
  return { titler: new ChatTitler(deps), broadcasts }
}

function runner(...answers: Array<string | Error>): TitleRunner {
  let call = 0
  return {
    label: 'fake',
    run: async () => {
      const answer = answers[Math.min(call++, answers.length - 1)]
      if (answer instanceof Error) throw answer
      return answer
    },
  }
}

/** The titler names the chat in the background; let its promise chain settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

beforeEach(() => {
  createMigratedDb()
  addProject(PROJECT, 'sb-titler')
  createConversation(CHAT, PROJECT, 'claude-code', 'the scheduler drops a job when two…')
})

describe('a chat seeded this run', () => {
  it('is named by the model when its first turn ends', async () => {
    const { titler: t, broadcasts } = titler()
    t.onChatSeeded(CHAT)
    t.onTurnEnded(CHAT)
    await settle()

    expect(getConversationTitleState(CHAT)).toMatchObject({ title: 'Fix the sync jitter', source: 'auto' })
    // Once when the call goes out and once when it lands, so a row can show it as pending.
    expect(broadcasts).toEqual([CHAT, CHAT])
  })

  it('is named once: a later turn end asks nobody', async () => {
    const runners = vi.fn(async () => [runner('Fix the sync jitter')])
    const { titler: t } = titler({ runners })
    t.onChatSeeded(CHAT)
    t.onTurnEnded(CHAT)
    await settle()
    t.onTurnEnded(CHAT)
    await settle()

    expect(runners).toHaveBeenCalledTimes(1)
  })

  it('keeps its seed when no model answers', async () => {
    const { titler: t } = titler({ runners: async () => [runner(new Error('no account'))] })
    t.onChatSeeded(CHAT)
    t.onTurnEnded(CHAT)
    await settle()

    expect(getConversationTitleState(CHAT)).toMatchObject({
      title: 'the scheduler drops a job when two…',
      source: 'seed',
      requestId: null,
    })
  })

  it('keeps its seed when the setting is off, and asks nobody', async () => {
    const runners = vi.fn(async () => [runner('Fix the sync jitter')])
    const { titler: t } = titler({ runners, settings: () => ({ enabled: false, model: 'auto' }) })
    t.onChatSeeded(CHAT)
    t.onTurnEnded(CHAT)
    await settle()

    expect(runners).not.toHaveBeenCalled()
    expect(getConversationTitleState(CHAT)?.source).toBe('seed')
  })

  it('loses to a rename made while the model is writing', async () => {
    let release: (() => void) | undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const { titler: t } = titler({
      runners: async () => [
        {
          label: 'slow',
          run: async () => {
            await held
            return 'Fix the sync jitter'
          },
        },
      ],
    })
    t.onChatSeeded(CHAT)
    t.onTurnEnded(CHAT)
    await settle()
    expect(getConversationTitleState(CHAT)?.requestId).not.toBeNull()

    updateConversationTitle(CHAT, 'Sync work')
    release?.()
    await settle()

    expect(getConversationTitleState(CHAT)).toMatchObject({ title: 'Sync work', source: 'user', requestId: null })
  })
})

describe('a chat this run did not seed', () => {
  it('is left alone, however many turns it ends', async () => {
    const runners = vi.fn(async () => [runner('Fix the sync jitter')])
    const { titler: t } = titler({ runners })
    t.onTurnEnded(CHAT)
    await settle()

    expect(runners).not.toHaveBeenCalled()
    expect(getConversationTitleState(CHAT)?.source).toBe('seed')
  })
})
