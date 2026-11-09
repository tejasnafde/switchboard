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
  RENAME_CHAT_DESCRIPTION,
  type RenameChatToolContext,
} from '../../src/main/mcp/rename-chat-tool'

const OWN = 'agent_own'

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
    isOpenChild: () => false,
    rename: (chatId, title) => {
      renamed.push([chatId, title])
      return 'renamed'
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

  it('says it names this chat and no other', () => {
    expect(RENAME_CHAT_DESCRIPTION).toMatch(/It names no other chat/)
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

  it('refuses the name a chat has before it is named, whatever its case', () => {
    expect(askedTitle(NEW_CONVERSATION_TITLE)).toMatchObject({ refusal: expect.any(String) })
    expect(askedTitle('new conversation')).toMatchObject({ refusal: expect.any(String) })
  })

  it('takes out what a chat list cannot show', () => {
    // A bidi override reverses the row around it; a zero-width joiner hides.
    expect(askedTitle('Fix\u202e the sync')).toBe('Fix the sync')
    expect(askedTitle('Fix\u0000the\u0007sync')).toBe('Fix the sync')
    expect(askedTitle('\u202e\u200b')).toMatchObject({ refusal: expect.any(String) })
  })

  it('refuses a name with no letter and no number in it', () => {
    expect(askedTitle('...')).toMatchObject({ refusal: expect.any(String) })
    expect(askedTitle('---')).toMatchObject({ refusal: expect.any(String) })
  })
})

describe('the tool', () => {
  it('renames the chat the agent is in', async () => {
    const { ctx, renamed } = context()
    const result = await call(ctx, { title: 'Sync work' })
    expect(result.isError).toBeUndefined()
    expect(renamed).toEqual([[OWN, 'Sync work']])
  })

  it('names no chat but its own: a chat argument is not even in the schema', async () => {
    const { ctx, renamed } = context()
    const schema = buildRenameChatTool(ctx)[0].inputSchema as { properties: Record<string, unknown> }
    expect(Object.keys(schema.properties)).toEqual(['title'])
    // An agent that passes one anyway is refused by the schema's own rule.
    await call(ctx, { title: 'Sync work', chat: 'agent_elsewhere' })
    expect(renamed).toEqual([[OWN, 'Sync work']])
  })

  it('refuses an open child, which answers only to its parent', async () => {
    const { ctx, renamed } = context({ isOpenChild: () => true })
    const result = await call(ctx, { title: 'Sync work' })
    expect(result.isError).toBe(true)
    expect(renamed).toEqual([])
  })

  it('says so, without an error, when the chat already has that name', async () => {
    const { ctx } = context({ rename: () => 'unchanged' })
    const result = await call(ctx, { title: 'Sync work' })
    expect(result.isError).toBeUndefined()
    expect(JSON.stringify(result.content)).toMatch(/already called/)
  })

  it('refuses in plan mode, and renames nothing', async () => {
    const { ctx, renamed, denials } = context({ runtimeMode: () => 'plan' })
    const result = await call(ctx, { title: 'Sync work' })
    expect(result.isError).toBe(true)
    expect(renamed).toEqual([])
    expect(denials).toEqual(['mcp__switchboard__rename_chat'])
  })

  it('tells the agent when the chat could not be renamed', async () => {
    const { ctx } = context({ rename: () => 'missing' })
    const result = await call(ctx, { title: 'Sync work' })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toMatch(/archived/)
  })

  it('refuses a bad name before it reaches the chat', async () => {
    const rename = vi.fn((): 'renamed' => 'renamed')
    const { ctx } = context({ rename })
    expect((await call(ctx, {})).isError).toBe(true)
    expect((await call(ctx, { title: '   ' })).isError).toBe(true)
    expect(rename).not.toHaveBeenCalled()
  })
})
