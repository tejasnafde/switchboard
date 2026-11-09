/**
 * `rename_chat`: the tool an agent calls when the user asks it to name a chat.
 * The rules here are what stops it being called for any other reason, and what
 * stops a bad name reaching the chat list.
 */
import { describe, expect, it, vi } from 'vitest'
import { NEW_CONVERSATION_TITLE, TITLE_MAX_LENGTH } from '../../src/shared/chat-titles'
import {
  askedTitle,
  buildRenameChatTool,
  chatFromArgs,
  RENAME_CHAT_DESCRIPTION,
  type RenameChatToolContext,
} from '../../src/main/mcp/rename-chat-tool'

const OWN = 'agent_own'
const OTHER = 'agent_other'

function context(overrides: Partial<RenameChatToolContext> = {}): {
  ctx: RenameChatToolContext
  renamed: Array<[string, string]>
  denials: string[]
} {
  const renamed: Array<[string, string]> = []
  const denials: string[] = []
  const ctx: RenameChatToolContext = {
    threadId: OWN,
    chatId: () => OWN,
    runtimeMode: () => 'sandbox',
    publish: (event) => {
      if (event.type === 'tool.denied') denials.push(event.toolName)
    },
    chats: () => [OWN, OTHER],
    rename: (chatId, title) => {
      renamed.push([chatId, title])
      return true
    },
    ...overrides,
  }
  return { ctx, renamed, denials }
}

const call = (ctx: RenameChatToolContext, args: Record<string, unknown>) => buildRenameChatTool(ctx)[0].call(args)

describe('the description', () => {
  it('says to call it only when the user asked, in so many words', () => {
    expect(RENAME_CHAT_DESCRIPTION).toMatch(/when the user has asked you to in so many words/)
    expect(RENAME_CHAT_DESCRIPTION).toMatch(/Never rename a chat on your own/)
  })
})

describe('askedTitle', () => {
  it('takes the name, with its spacing tidied', () => {
    expect(askedTitle('  Sync   work ')).toBe('Sync work')
  })

  it('refuses a name that is not one', () => {
    expect(askedTitle('')).toMatchObject({ refusal: expect.stringContaining('title') })
    expect(askedTitle('   ')).toMatchObject({ refusal: expect.any(String) })
    expect(askedTitle(7)).toMatchObject({ refusal: expect.any(String) })
    expect(askedTitle(undefined)).toMatchObject({ refusal: expect.any(String) })
  })

  it('refuses a name longer than a title may be', () => {
    expect(askedTitle('x'.repeat(TITLE_MAX_LENGTH))).toBe('x'.repeat(TITLE_MAX_LENGTH))
    expect(askedTitle('x'.repeat(TITLE_MAX_LENGTH + 1))).toMatchObject({ refusal: expect.any(String) })
  })

  it('refuses the name a chat has before it is named', () => {
    expect(askedTitle(NEW_CONVERSATION_TITLE)).toMatchObject({ refusal: expect.any(String) })
  })
})

describe('chatFromArgs', () => {
  const chats = [OTHER]

  it('names the chat the agent is in when none is given', () => {
    expect(chatFromArgs({}, OWN, chats)).toBe(OWN)
    expect(chatFromArgs({ chat: '  ' }, OWN, chats)).toBe(OWN)
  })

  it('takes a chat the agent can see', () => {
    expect(chatFromArgs({ chat: OTHER }, OWN, chats)).toBe(OTHER)
  })

  it('refuses a chat the agent cannot see', () => {
    expect(chatFromArgs({ chat: 'agent_elsewhere' }, OWN, chats)).toMatchObject({
      refusal: expect.stringContaining('list_agent_sessions'),
    })
  })
})

describe('the tool', () => {
  it('renames the chat the agent is in', async () => {
    const { ctx, renamed } = context()
    const result = await call(ctx, { title: 'Sync work' })
    expect(result.isError).toBeUndefined()
    expect(renamed).toEqual([[OWN, 'Sync work']])
  })

  it('renames another chat the agent can see', async () => {
    const { ctx, renamed } = context()
    await call(ctx, { title: 'Sync work', chat: OTHER })
    expect(renamed).toEqual([[OTHER, 'Sync work']])
  })

  it('refuses in plan mode, and renames nothing', async () => {
    const { ctx, renamed, denials } = context({ runtimeMode: () => 'plan' })
    const result = await call(ctx, { title: 'Sync work' })
    expect(result.isError).toBe(true)
    expect(renamed).toEqual([])
    expect(denials).toEqual(['mcp__switchboard__rename_chat'])
  })

  it('tells the agent when the chat could not be renamed', async () => {
    const { ctx } = context({ rename: () => false })
    const result = await call(ctx, { title: 'Sync work' })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toMatch(/archived/)
  })

  it('refuses a bad name before it reaches the chat', async () => {
    const rename = vi.fn(() => true)
    const { ctx } = context({ rename })
    expect((await call(ctx, {})).isError).toBe(true)
    expect((await call(ctx, { title: '   ' })).isError).toBe(true)
    expect(rename).not.toHaveBeenCalled()
  })
})
