/**
 * `rename_chat`: the agent gives a chat the name the user asked for.
 *
 * It exists because the user sometimes says "call this chat X" to the agent
 * rather than renaming it themselves, and the agent had no way to do it. It is
 * the user's words either way, so the title is stored as `user`, which is the
 * strongest kind: no model-written title replaces it, and a title being
 * written when this lands is dropped (`updateConversationTitle`).
 *
 * That is also why the description is so plain about when to call it. An agent
 * that renames a chat because the subject drifted would be taking a decision
 * the user did not ask for, and the user would find their own name gone.
 *
 * Nothing leaves this machine, so there is no approval card: plan mode refuses
 * it, every other mode runs it, as with `link_pull_request`.
 */
import { NEW_CONVERSATION_TITLE, TITLE_MAX_LENGTH } from '@shared/chat-titles'
import type { RuntimeEvent, RuntimeMode } from '@shared/provider-events'
import { decidePermission, denialMessage } from '../provider/policy'
import { createMainLogger } from '../logger'
import { toolText, type McpTool, type McpToolResult } from './mcp-session'

const log = createMainLogger('mcp:rename-chat')

export const RENAME_CHAT_TOOL = 'rename_chat'

export interface RenameChatToolContext {
  threadId: string
  /** The chat the agent is running in, which is what it names by default. */
  chatId(): string
  runtimeMode(): RuntimeMode
  publish(event: RuntimeEvent): void
  /** The ids of the chats this agent may name, its own included. */
  chats(): string[]
  /** Stores the title and tells every client. False when no chat has that id. */
  rename(chatId: string, title: string): boolean
}

export const RENAME_CHAT_DESCRIPTION = [
  'Rename a chat, when the user has asked you to in so many words ("call this chat X", "rename this to X").',
  'Never rename a chat on your own: not because the subject moved on, not to tidy up, not because the name looks wrong to you.',
  'The name belongs to the user, who chose it or let Switchboard choose it, and your rename replaces it for good.',
  'When the user has not asked, leave the title alone and say what you would have called it instead.',
  'Pass "title" with the name the user asked for, and "chat" with a chat id from list_agent_sessions to name another chat.',
  'Without "chat" it names the chat you are in. Refused in plan mode.',
].join('\n')

/**
 * A title the user asked for, or why it cannot be used. Shared by the local
 * tool and the bridge's, so an agent meets the same rule either way.
 */
export function askedTitle(value: unknown): string | { refusal: string } {
  const raw = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  if (raw === '') return { refusal: 'Pass "title" with the name the user asked for.' }
  if ([...raw].length > TITLE_MAX_LENGTH) {
    return { refusal: `A chat title is at most ${TITLE_MAX_LENGTH} characters. "${raw}" is longer.` }
  }
  if (raw === NEW_CONVERSATION_TITLE) {
    return { refusal: `"${NEW_CONVERSATION_TITLE}" is the name a chat has before it is named.` }
  }
  return raw
}

/** The chat the arguments name, or why none was found. */
export function chatFromArgs(
  args: Record<string, unknown>,
  ownChatId: string,
  chats: readonly string[],
): string | { refusal: string } {
  const asked = typeof args.chat === 'string' ? args.chat.trim() : ''
  if (asked === '') return ownChatId
  if (asked === ownChatId || chats.includes(asked)) return asked
  return {
    refusal: `No chat here has the id "${asked}". Call list_agent_sessions for the chats you can name.`,
  }
}

export function buildRenameChatTool(ctx: RenameChatToolContext): McpTool[] {
  const tool: McpTool = {
    name: RENAME_CHAT_TOOL,
    description: RENAME_CHAT_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'The name the user asked for.' },
        chat: { type: 'string', description: 'A chat id from list_agent_sessions. Absent: the chat you are in.' },
      },
      required: ['title'],
      additionalProperties: false,
    },
    annotations: { title: 'Rename a chat', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async call(args) {
      const refusedByMode = refusePlan(ctx)
      if (refusedByMode) return refusedByMode
      const title = askedTitle(args.title)
      if (typeof title !== 'string') return toolText(title.refusal, true)
      const target = chatFromArgs(args, ctx.chatId(), ctx.chats())
      if (typeof target !== 'string') return toolText(target.refusal, true)
      if (!ctx.rename(target, title)) {
        return toolText('That chat could not be renamed. It may have been archived.', true)
      }
      log.info(`agent renamed a chat it was asked to rename: ${target}`)
      return toolText(`Renamed. The chat is called "${title}" on every device.`)
    },
  }
  return [tool]
}

function refusePlan(ctx: RenameChatToolContext): McpToolResult | null {
  const mode = ctx.runtimeMode()
  const name = `mcp__switchboard__${RENAME_CHAT_TOOL}`
  if (decidePermission(mode, name) !== 'deny') return null
  const reason = denialMessage(mode, name)
  ctx.publish({ type: 'tool.denied', threadId: ctx.threadId, toolName: name, reason, mode })
  return toolText(`${reason} Nothing was renamed.`, true)
}
