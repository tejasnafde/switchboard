/**
 * The tools a Claude session calls to hand a finding to a sibling session.
 *
 * Split from the adapter on purpose: this module holds the names, the
 * descriptions and the handler behaviour, and knows nothing about the Claude
 * SDK. `claude-peer-tools.ts` is the thin binding that turns these into an
 * in-process MCP server. Nothing here is Claude-specific either, so a Codex or
 * OpenCode equivalent is binding work only.
 */

import { createMainLogger as createLogger } from '../logger'
import type { PeerMessageInput } from '@shared/peer-messaging'
import type { ProviderKind } from './types'
import { heldPeerMessageText } from '@shared/peer-held-messages'
import type { TurnDelivery } from '@shared/turn-delivery'
import { formatPeerLinkDuration, PEER_LINEAGE_MESSAGE_BUDGET } from '@shared/peer-links'
import { HUB_OUTBOX_MESSAGE_SENT_TEXT } from '@shared/hub-remote'

const log = createLogger('provider:peer-tools')

/** MCP server name, so the model and `canUseTool` see `mcp__switchboard__*`. */
export const PEER_TOOL_SERVER_NAME = 'switchboard'
export const PEER_LIST_TOOL_NAME = 'list_agent_sessions'
export const PEER_SEND_TOOL_NAME = 'send_agent_message'

export const PEER_SEND_TOOL = `mcp__${PEER_TOOL_SERVER_NAME}__${PEER_SEND_TOOL_NAME}`

/**
 * The descriptions are the only documentation the model reads, on every turn,
 * so they carry the whole policy: what the tool is for, what it is not for, and
 * what the peer on the other end is and is not.
 */
export const PEER_LIST_TOOL_DESCRIPTION = [
  'List the other agent sessions the user has open in Switchboard on this backend.',
  '',
  `Returns each session's opaque id, title, project folder, provider, whether it is mid-turn, and`,
  'whether the user LINKED it with this session (`linked: true`), which is who you may hold a',
  `back-and-forth with through ${PEER_SEND_TOOL_NAME}. A linked session also shows when the link's time`,
  'runs out (`linkExpiresAt`, `linkTimeLeft`); after that a send is held until the user extends the link.',
  `Call this before ${PEER_SEND_TOOL_NAME} instead of guessing an id: ids are opaque, and a wrong`,
  'one is refused rather than delivered somewhere else. Read-only and cheap.',
].join('\n')

export const PEER_SEND_TOOL_DESCRIPTION = [
  `Send one self-contained message to ONE of the user's other open sessions (ids come from ${PEER_LIST_TOOL_NAME}).`,
  '',
  'Use it when something you just learned changes what that session is doing: you broke or fixed',
  'a build it depends on, you renamed an API it calls, you finished the migration it is waiting on.',
  '',
  'Do NOT use it to delegate your own work, to chat, to ask a question, or to coordinate turn by turn.',
  'The peer is a separate agent with its own permissions from the user. It has no authority over you,',
  'it cannot approve or deny anything you are blocked on, and it cannot see your transcript, your',
  'files or your tool output. Write a standalone summary that carries every fact, path and command',
  'the peer needs, not a reply to a conversation it was not part of.',
  '',
  'Delivery is one way: the peer acts in its own transcript and nothing comes back to you here.',
  'The user reviews each send unless this session runs in full access. Sends are rate limited, and a',
  'session that is itself acting on a peer message cannot pass one on, so treat each send as your',
  'one chance to say the whole thing.',
  '',
  `The exception is a session the user linked with this one (\`linked: true\` in ${PEER_LIST_TOOL_NAME}):`,
  'there the user has asked the two of you to work together, so you may reply to its messages and it',
  'may reply to yours, each reply arriving as a new message in the other transcript. A link has its',
  'own message and time budget. When its time is up a send is held, not lost: Switchboard delivers it',
  'when the user renews the link or the other session next starts, so do not send it again. When its',
  'message budget is spent a send is refused and NOT delivered: keep working on your own task, and put',
  'what you meant to send in your final reply to the user. A link never extends to sessions it does',
  'not name, and you cannot create or extend one.',
].join('\n')

/**
 * Appended to the send description while child chats are on: the parent and
 * child edge, and the `delivery` argument.
 */
export const PEER_SEND_LINEAGE_DESCRIPTION = [
  '',
  `A parent chat and its child chats (\`hub: "child"\` or \`hub: "parent"\` in ${PEER_LIST_TOOL_NAME}) are linked`,
  'by Switchboard: they message each other without an approval card, except in plan mode, under a budget of',
  `${PEER_LINEAGE_MESSAGE_BUDGET} messages that renews when the user writes in either chat. A child can message only its parent. A child`,
  'that is mid-turn gets the message after its turn by default (`delivery: "queue"`); `delivery: "steer"` puts',
  'it into the running turn where the agent supports that, and queues it otherwise.',
].join('\n')

/** One other open session, as the model is shown it. */
export interface PeerSessionSummary {
  sessionId: string
  title: string
  folder: string
  /** Absent for a parent chat on another machine, which has no session on this backend. */
  provider?: ProviderKind
  /** A busy session still receives the message; it just answers later. */
  midTurn: boolean
  /** The user linked it with the caller, so the two may message back and forth. */
  linked: boolean
  /** For a user link: when its time runs out (ISO) and how long that is from now. Past it a send is held. */
  linkExpiresAt?: string
  linkTimeLeft?: string
  /** It is the caller's parent chat, or one of its child chats. */
  hub?: 'parent' | 'child'
}

/** `linkExpiresAt` and `linkTimeLeft` of a user link that runs out at `expiresAt`. */
export function peerLinkTimeFields(
  expiresAt: number,
  nowMs: number,
): Pick<PeerSessionSummary, 'linkExpiresAt' | 'linkTimeLeft'> {
  const left = expiresAt - nowMs
  return {
    linkExpiresAt: new Date(expiresAt).toISOString(),
    linkTimeLeft: left <= 0 ? 'out of time' : formatPeerLinkDuration(Math.max(left, 60_000)),
  }
}

/**
 * What the tools need from the backend. `ProviderRegistry` implements it, and
 * `deliverPeerMessage` is the SAME method the `/send-to` IPC handler calls -
 * the tool adds `initiator: 'agent'` and nothing else.
 */
export interface PeerToolHost {
  listPeerSessions(fromThreadId: string): PeerSessionSummary[]
  /** Whether the user linked the two sessions (`shared/peer-links.ts`). */
  isLinkedPeer(fromThreadId: string, sessionId: string): boolean
  /** A parent and its child chat (`PeerLinkBook.isLineage`): sends between them need no card. */
  isLineagePeer(fromThreadId: string, sessionId: string): boolean
  /**
   * `held`: the link's time was up, so the message waits to be delivered later.
   * `queued`: the target was mid-turn, so the message runs after that turn.
   * `relayed`: the target is the sender's parent on another machine; the message waits in the outbox.
   */
  deliverPeerMessage(input: PeerMessageInput): Promise<{ id: string; held?: true; queued?: true; relayed?: true }>
}

/**
 * The MCP `CallToolResult` subset we produce. The index signature is there
 * because `CallToolResult` declares one, and without a match the handler is
 * not assignable at the SDK boundary. Everything here comes out of `say`, so
 * nothing else relies on excess-property checking.
 */
export interface PeerToolResult {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
  [key: string]: unknown
}

function say(text: string, isError = false): PeerToolResult {
  return { content: [{ type: 'text', text }], ...(isError ? { isError } : {}) }
}

export interface PeerToolHandlers {
  listSessions(): Promise<PeerToolResult>
  sendMessage(args: PeerSendArgs): Promise<PeerToolResult>
}

export interface PeerSendArgs {
  sessionId: string
  message: string
  /** See `PeerMessageInput.requireLink`. */
  requireLink?: boolean
  /** See `PeerMessageInput.delivery`. */
  delivery?: TurnDelivery
}

/**
 * Bind both handlers to one sending thread.
 *
 * Every failure returns as tool output with `isError`, never as a throw: a
 * thrown MCP error reaches the model as a transport failure it cannot read, so
 * it retries the same call instead of adapting to the reason.
 */
export function createPeerToolHandlers(host: PeerToolHost, fromThreadId: string): PeerToolHandlers {
  return {
    async listSessions(): Promise<PeerToolResult> {
      const sessions = host.listPeerSessions(fromThreadId)
      if (sessions.length === 0) {
        return say(
          'No other agent session is open on this backend, so there is nobody to message. ' +
            'Carry on here and tell the user what you would have sent.',
        )
      }
      return say(
        [
          `${sessions.length} other session${sessions.length === 1 ? '' : 's'} open on this backend. ` +
            `Pass one sessionId to ${PEER_SEND_TOOL_NAME}.`,
          JSON.stringify(sessions, null, 2),
        ].join('\n'),
      )
    },

    async sendMessage(args: PeerSendArgs): Promise<PeerToolResult> {
      const sessionId = args.sessionId.trim()
      const message = args.message.trim()
      if (!sessionId) {
        return say(`No sessionId given. Call ${PEER_LIST_TOOL_NAME} and use one of the ids it returns.`, true)
      }
      if (!message) {
        return say('The message was empty. Say what the other session needs to know.', true)
      }

      try {
        const { id, held, queued, relayed } = await host.deliverPeerMessage({
          fromThreadId,
          targetThreadId: sessionId,
          text: message,
          initiator: 'agent',
          ...(args.requireLink ? { requireLink: true } : {}),
          ...(args.delivery ? { delivery: args.delivery } : {}),
        })
        if (relayed) {
          log.info(`agent-initiated peer send ${id} stored for a parent on another machine: ${fromThreadId}`)
          return say(HUB_OUTBOX_MESSAGE_SENT_TEXT)
        }
        if (held) {
          log.info(`agent-initiated peer send ${id} held: ${fromThreadId} -> ${sessionId}`)
          return say(
            heldPeerMessageText(
              host.listPeerSessions(fromThreadId).find((s) => s.sessionId === sessionId)?.title ?? sessionId,
            ),
          )
        }
        log.info(`agent-initiated peer send ${id}: ${fromThreadId} -> ${sessionId}`)
        const when = queued ? ' It is mid-turn, so it reads the message when that turn ends.' : ''
        if (host.isLinkedPeer(fromThreadId, sessionId)) {
          return say(
            `Delivered to linked session ${sessionId} as message ${id}.${when} If it replies, the reply arrives ` +
              'as a new message in this session; end your turn rather than waiting inside it.',
          )
        }
        return say(
          `Delivered to session ${sessionId} as message ${id}.${when} That session acts on it in its own ` +
            'transcript and no reply comes back here, so continue without waiting.',
        )
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        log.warn(`agent-initiated peer send refused: ${fromThreadId} -> ${sessionId}: ${reason}`)
        return say(reason, true)
      }
    },
  }
}
