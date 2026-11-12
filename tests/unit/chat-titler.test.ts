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
import { ChatTitler, TITLE_AT_ONCE, type ChatTitlerDeps } from '../../src/main/conversations/chat-titler'
import type { TitleRunner } from '../../src/main/conversations/title-attempts'

const PROJECT = '/tmp/sb-titler'
const CHAT = 'agent_1700000000001'

function titler(overrides: Partial<ChatTitlerDeps> = {}): { titler: ChatTitler; broadcasts: string[] } {
  const broadcasts: string[] = []
  const deps: ChatTitlerDeps = {
    rootId: (id) => id,
    settleMs: 0,
    chatRows: () => [
      { role: 'user', text: 'the scheduler drops a job when two fire at once' },
      { role: 'assistant', text: 'two timers share a key' },
    ],
    currentTitle: () => 'Sync work',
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

/**
 * The titler holds a turn end for a moment (an error may follow it) and then
 * names the chat in the background. Let both the timer and the promise chain run.
 */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0))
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

describe('a first turn that ends before its seed commits', () => {
  it('is still named once the seed arrives', async () => {
    const { titler: t } = titler()
    t.onTurnEnded(CHAT)
    t.onChatSeeded(CHAT)
    await settle()

    expect(getConversationTitleState(CHAT)).toMatchObject({ title: 'Fix the sync jitter', source: 'auto' })
  })
})

describe('a first turn that never finished', () => {
  it('names nothing, then or at any later turn', async () => {
    const runners = vi.fn(async () => [runner('Fix the sync jitter')])
    const { titler: t } = titler({ runners })
    t.onChatSeeded(CHAT)
    t.onFirstTurnLost(CHAT)
    t.onTurnEnded(CHAT)
    await settle()

    expect(runners).not.toHaveBeenCalled()
    expect(getConversationTitleState(CHAT)?.source).toBe('seed')
  })
})

describe('an error that follows the turn end', () => {
  it('takes the naming back, because that turn failed', async () => {
    const runners = vi.fn(async () => [runner('Fix the sync jitter')])
    const { titler: t } = titler({ runners })
    t.onChatSeeded(CHAT)
    t.onTurnEnded(CHAT)
    // Claude reports the error just after it ends the turn.
    t.onFirstTurnLost(CHAT)
    await settle()

    expect(runners).not.toHaveBeenCalled()
    expect(getConversationTitleState(CHAT)?.source).toBe('seed')
  })
})

describe('the app closing', () => {
  it('starts nothing that was still waiting', async () => {
    const runners = vi.fn(async () => [runner('Fix the sync jitter')])
    const { titler: t } = titler({ runners })
    t.onChatSeeded(CHAT)
    t.onTurnEnded(CHAT)
    t.stop()
    await settle()

    expect(runners).not.toHaveBeenCalled()
  })
})

function heldRunner(): { runner: TitleRunner; release: () => void } {
  let release = (): void => undefined
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  return {
    runner: {
      label: 'slow',
      run: async () => {
        await held
        return 'Fix the sync jitter'
      },
    },
    release: () => release(),
  }
}

describe('a call already out', () => {
  it('writes nothing and tells nobody once the app is closing', async () => {
    const slow = heldRunner()
    const { titler: t, broadcasts } = titler({ runners: async () => [slow.runner] })
    t.onChatSeeded(CHAT)
    t.onTurnEnded(CHAT)
    await settle()
    const before = broadcasts.length

    t.stop()
    slow.release()
    await settle()

    expect(getConversationTitleState(CHAT)?.source).toBe('seed')
    expect(broadcasts).toHaveLength(before)
  })

  it('is dropped when the first turn is lost, for example by Stop', async () => {
    const slow = heldRunner()
    const { titler: t } = titler({ runners: async () => [slow.runner] })
    t.onChatSeeded(CHAT)
    t.onTurnEnded(CHAT)
    await settle()

    t.onFirstTurnLost(CHAT)
    slow.release()
    await settle()

    expect(getConversationTitleState(CHAT)).toMatchObject({ source: 'seed', requestId: null })
  })
})

describe('several chats started together', () => {
  it('writes at most TITLE_AT_ONCE titles at a time, and loses none', async () => {
    const ids = ['agent_a', 'agent_b', 'agent_c', 'agent_d']
    for (const id of ids) createConversation(id, PROJECT, 'claude-code', 'seed')
    let running = 0
    let highest = 0
    const release: Array<() => void> = []
    const { titler: t } = titler({
      runners: async () => [
        {
          label: 'slow',
          run: async () => {
            running += 1
            highest = Math.max(highest, running)
            await new Promise<void>((resolve) => release.push(resolve))
            running -= 1
            return 'Fix the sync jitter'
          },
        },
      ],
    })
    for (const id of ids) {
      t.onChatSeeded(id)
      t.onTurnEnded(id)
    }
    await settle()
    expect(highest).toBe(TITLE_AT_ONCE)

    // Letting each one finish starts the next, until every chat is named.
    for (let i = 0; i < ids.length; i++) {
      release.shift()?.()
      await settle()
    }
    for (const id of ids) expect(getConversationTitleState(id)?.title).toBe('Fix the sync jitter')
  })
})

describe('a live event carrying a rotated session id', () => {
  it('names the chat row that id belongs to', async () => {
    const rotated = '11111111-2222-3333-4444-555555555555'
    const { titler: t } = titler({ rootId: (id) => (id === rotated ? CHAT : id) })
    t.onChatSeeded(CHAT)
    t.onTurnEnded(rotated)
    await settle()

    expect(getConversationTitleState(CHAT)).toMatchObject({ title: 'Fix the sync jitter', source: 'auto' })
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

describe('a title the user asks for again', () => {
  it('runs for a chat a person named, and writes what the model answers', async () => {
    updateConversationTitle(CHAT, 'Sync work')
    const { titler: t } = titler()

    expect(await t.regenerate(CHAT)).toBeNull()
    await settle()

    expect(getConversationTitleState(CHAT)).toMatchObject({ title: 'Fix the sync jitter', source: 'auto' })
  })

  it('runs however the setting is set: the user asked for this one by hand', async () => {
    const { titler: t } = titler({ settings: () => ({ enabled: false, model: 'auto' }) })

    expect(await t.regenerate(CHAT)).toBeNull()
    await settle()

    expect(getConversationTitleState(CHAT)?.title).toBe('Fix the sync jitter')
  })

  it('refuses while a title is already being written', async () => {
    const { titler: t } = titler({
      runners: async () => [{ label: 'slow', run: () => new Promise<string>(() => {}) }],
    })
    expect(await t.regenerate(CHAT)).toBeNull()
    await settle()

    expect(await t.regenerate(CHAT)).toMatch(/already being written/)
  })

  it('is not dropped by a Stop on the chat', async () => {
    const slow = heldRunner()
    const { titler: t } = titler({ runners: async () => [slow.runner] })
    expect(await t.regenerate(CHAT)).toBeNull()
    await settle()

    t.onFirstTurnLost(CHAT)
    slow.release()
    await settle()

    expect(getConversationTitleState(CHAT)?.title).toBe('Fix the sync jitter')
  })

  it('refuses a chat with nothing in it', async () => {
    const { titler: t } = titler({ chatRows: () => [] })
    expect(await t.regenerate(CHAT)).toMatch(/nothing to name/)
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
    await t.regenerate(CHAT)
    await settle()

    updateConversationTitle(CHAT, 'Named by hand')
    release?.()
    await settle()

    expect(getConversationTitleState(CHAT)).toMatchObject({ title: 'Named by hand', source: 'user' })
  })
})
