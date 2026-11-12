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
 *
 * It renames the agent's OWN chat and nothing else. `list_agent_sessions`
 * shows every live chat on the Mac, so taking a chat id here would let an
 * agent rename a chat of another project it has no link to, with no card and
 * on nothing but text it read somewhere. "Rename this chat" is the whole ask,
 * so that is the whole tool, and an open child is refused as it is everywhere.
 */
import { NEW_CONVERSATION_TITLE, TITLE_MAX_LENGTH } from '@shared/chat-titles'
import type { RuntimeEvent, RuntimeMode } from '@shared/provider-events'
import { decidePermission, denialMessage } from '../provider/policy'
import { createMainLogger } from '../logger'
import { toolText, type McpTool, type McpToolResult } from './mcp-session'

const log = createMainLogger('mcp:rename-chat')

const CHILD_REFUSAL = 'A child chat cannot rename anything. Report the name to your parent chat instead.'

export const RENAME_CHAT_TOOL = 'rename_chat'

export interface RenameChatToolContext {
  threadId: string
  /** The chat the agent is running in, which is the only one it may name. */
  chatId(): string
  runtimeMode(): RuntimeMode
  publish(event: RuntimeEvent): void
  /** An open child chat answers only to its parent; it names nothing. */
  isOpenChild(): boolean
  /** Stores the title and tells every client. False when the chat is gone. */
  rename(chatId: string, title: string): RenameOutcome
}

/** `unchanged`: the chat already carries that name, which is not a failure. */
export type RenameOutcome = 'renamed' | 'unchanged' | 'missing'

export const RENAME_CHAT_DESCRIPTION = [
  'Rename THIS chat, when the user has asked you to in so many words ("call this chat X", "rename this to X").',
  'Never rename a chat on your own: not because the subject moved on, not to tidy up, not because the name looks wrong to you.',
  'The name belongs to the user, who chose it or let Switchboard choose it, and your rename replaces it for good.',
  'When the user has not asked, leave the title alone and say what you would have called it instead.',
  'Pass "title" with the name the user asked for. It names no other chat. Refused in plan mode.',
].join('\n')

/**
 * A title the user asked for, or why it cannot be used. Shared by the local
 * tool and the bridge's, so an agent meets the same rule either way.
 */
export function askedTitle(value: unknown): string | { refusal: string } {
  // A chat title is one line in a list. Control characters, the bidi overrides
  // and zero-width characters are not spacing: a title holding one can reverse
  // the row around it or read as empty, and this text can come from a file the
  // agent was told to read, so it is taken out rather than trusted.
  const raw =
    typeof value === 'string'
      ? value
          .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
          .replace(/\s+/g, ' ')
          .trim()
      : ''
  if (raw === '') return { refusal: 'Pass "title" with the name the user asked for.' }
  if ([...raw].length > TITLE_MAX_LENGTH) {
    return { refusal: `A chat title is at most ${TITLE_MAX_LENGTH} characters.` }
  }
  if (raw.toLowerCase() === NEW_CONVERSATION_TITLE.toLowerCase()) {
    return { refusal: `"${NEW_CONVERSATION_TITLE}" is the name a chat has before it is named.` }
  }
  if (!/[\p{L}\p{N}]/u.test(raw)) {
    return { refusal: 'A chat title needs a letter or a number in it.' }
  }
  return raw
}

export function buildRenameChatTool(ctx: RenameChatToolContext): McpTool[] {
  const tool: McpTool = {
    name: RENAME_CHAT_TOOL,
    description: RENAME_CHAT_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: { title: { type: 'string', description: 'The name the user asked for.' } },
      required: ['title'],
      additionalProperties: false,
    },
    // Destructive: the name it replaces is not kept anywhere, so the user
    // cannot get it back from Switchboard.
    annotations: { title: 'Rename this chat', readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async call(args) {
      const refusedByMode = refusePlan(ctx)
      if (refusedByMode) return refusedByMode
      if (ctx.isOpenChild()) return toolText(CHILD_REFUSAL, true)
      const title = askedTitle(args.title)
      if (typeof title !== 'string') return toolText(title.refusal, true)
      const chatId = ctx.chatId()
      const outcome = ctx.rename(chatId, title)
      if (outcome === 'missing') {
        return toolText('This chat could not be renamed. It may have been archived.', true)
      }
      log.info(`agent renamed its chat on request: ${chatId} (${outcome})`)
      return toolText(
        outcome === 'unchanged'
          ? `The chat was already called "${title}".`
          : `Renamed. The chat is called "${title}" on every device.`,
      )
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
