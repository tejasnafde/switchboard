/**
 * `settle_chat`: the agent takes its own finished chat out of Recents, because
 * the user asked it to ("once the PRs are merged, settle yourself").
 *
 * The chat settles when the running turn ends, not at the call: a settled chat
 * is one with nothing going on, and the agent is still writing its last reply.
 * `afterTurn` only leaves the request; the registry checks the rule again at
 * the turn end and drops the request on a new user message, a Stop, a failure
 * or a usage limit.
 *
 * As with `rename_chat`: it acts on the chat the agent runs in and takes no
 * chat id, an open child is refused, plan mode refuses it, and there is no
 * approval card, since nothing leaves this machine and every client offers Undo.
 */
import type { RuntimeEvent, RuntimeMode } from '@shared/provider-events'
import { decidePermission, denialMessage } from '../provider/policy'
import { createMainLogger } from '../logger'
import { toolText, type McpTool } from './mcp-session'

const log = createMainLogger('mcp:settle-chat')

export const SETTLE_CHAT_TOOL = 'settle_chat'

/** Why a chat cannot settle now, or null when it can. */
export type SettleBlock = 'children' | 'needs_user' | null

export interface SettleChatToolContext {
  threadId: string
  /** The chat the agent is running in, which is the only one it may settle. */
  chatId(): string
  runtimeMode(): RuntimeMode
  publish(event: RuntimeEvent): void
  /** An open child chat is settled by its parent. */
  isOpenChild(): boolean
  blockedBy(chatId: string): SettleBlock
  /** Settles the chat when its running turn ends. */
  afterTurn(chatId: string): void
}

export const SETTLE_CHAT_DESCRIPTION = [
  'Settle THIS chat: it leaves the "Done recently" list on every device. Nothing is deleted or archived.',
  'Call it only when the user has asked for it in so many words ("settle yourself once the PRs are merged"), and only once what they named is done and you have checked it.',
  'Never settle a chat on your own because the work looks finished. If something failed or is still open, do not call it: say so instead.',
  'It takes effect when this turn ends, so make it your last call and then write your closing reply. The user gets an Undo, and a new message brings the chat back.',
  'It settles no other chat. Refused in plan mode, while a card waits for the user, and while child chats are open.',
].join('\n')

const BLOCKED: Record<Exclude<SettleBlock, null>, string> = {
  children: 'This chat still has open child chats. Settle them first with settle_children, then call this again.',
  needs_user: 'A card in this chat still waits for the user, so it cannot settle yet.',
}

export function buildSettleChatTool(ctx: SettleChatToolContext): McpTool[] {
  return [
    {
      name: SETTLE_CHAT_TOOL,
      description: SETTLE_CHAT_DESCRIPTION,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { title: 'Settle this chat', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      async call() {
        const mode = ctx.runtimeMode()
        const name = `mcp__switchboard__${SETTLE_CHAT_TOOL}`
        if (decidePermission(mode, name) === 'deny') {
          const reason = denialMessage(mode, name)
          ctx.publish({ type: 'tool.denied', threadId: ctx.threadId, toolName: name, reason, mode })
          return toolText(`${reason} The chat was not settled.`, true)
        }
        if (ctx.isOpenChild()) {
          return toolText('A child chat does not settle itself. Report to your parent chat, which settles it.', true)
        }
        const chatId = ctx.chatId()
        const blocked = ctx.blockedBy(chatId)
        if (blocked) return toolText(BLOCKED[blocked], true)
        ctx.afterTurn(chatId)
        log.info(`agent asked to settle its chat after this turn: ${chatId}`)
        return toolText('This chat settles when this turn ends. Write your closing reply now.')
      },
    },
  ]
}
