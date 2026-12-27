/**
 * A message sent while the agent is working is either steered into the
 * running turn (the agent reads it at its next step) or queued until the turn
 * ends. Claude and Codex accept a steer natively: Claude's SDK reads a
 * mid-turn message at the next tool boundary, Codex takes `turn/steer`.
 * OpenCode 1.x and Antigravity 1.5+ take a second `session/prompt` mid-turn,
 * GitHub Copilot a `_session/steering` request; the session says so with `canSteer`. Any other ACP agent (Gemini CLI, ...)
 * cannot take a mid-turn message, so everything it gets is queued.
 * Queueing is done by the backend: the client sends at once with
 * `delivery: 'queue'` and the adapter holds the message until the running
 * turn ends (see `QueuedTurnSummary` for what a client can do meanwhile).
 */

import { speaksAcp } from './acp-agents'
import { stripSenderLine, takesSenderLine } from './sender-line'
import { agentLabel, toAgentProvider } from './types'

export type TurnDelivery = 'steer' | 'queue'

/**
 * Accepts either spelling of Claude (`claude` / `claude-code`).
 * An ACP agent steers only when the running session advertises `canSteer: true`
 * (OpenCode 1.x, agy 1.5+); without it (older backend or agent) clients queue safely.
 */
export function canSteer(provider: string | undefined | null, sessionCanSteer?: boolean): boolean {
  if (provider === 'antigravity') return sessionCanSteer === true
  if (typeof sessionCanSteer === 'boolean') return sessionCanSteer
  return !speaksAcp(provider)
}

/** Should a message sent now wait for the running turn to end? */
export function waitsForIdle(
  provider: string | undefined | null,
  busy: boolean,
  delivery: TurnDelivery,
  sessionCanSteer?: boolean,
): boolean {
  return busy && (delivery === 'queue' || !canSteer(provider, sessionCanSteer))
}

/**
 * How an agent's message to another chat goes in, when the sender asked for
 * `requested`. Idle: an ordinary turn (undefined). Mid-turn it steers only when
 * asked to, where the provider can, and while the turn is not compacting or
 * being stopped (a steer there is lost or ends up in the wrong turn); every
 * other case queues behind the running turn.
 */
export function peerDelivery(
  provider: string | undefined | null,
  midTurn: boolean,
  requested: TurnDelivery,
  steerBlocked: boolean,
  sessionCanSteer?: boolean,
): TurnDelivery | undefined {
  if (!midTurn) return undefined
  return requested === 'steer' && canSteer(provider, sessionCanSteer) && !steerBlocked ? 'steer' : 'queue'
}

/**
 * How the user's own mid-turn message goes in. While the turn compacts a
 * steer would land inside the summary, and a `/compact` steered into a
 * running turn is plain text, not a command, so both wait for the turn to
 * end. Idle, or already queued: unchanged.
 */
export function userTurnDelivery(
  requested: TurnDelivery | undefined,
  midTurn: boolean,
  compacting: boolean,
  isCompactCommand: boolean,
): TurnDelivery | undefined {
  if (!midTurn || requested === 'queue') return requested
  return compacting || isCompactCommand ? 'queue' : requested
}

/** Settings key for what a plain Enter does while the agent works. */
export const FOLLOW_UP_DEFAULT_KEY = 'chat.followUpDefault'

/** Anything but an explicit `queue` means steer, which is what Enter always did. */
export function parseFollowUpDefault(value: string | null | undefined): TurnDelivery {
  return value === 'queue' ? 'queue' : 'steer'
}

/**
 * The delivery a mid-turn send asks for: Enter (and the Send button) takes
 * the user's default, the second shortcut (Alt/Option+Enter) the other one.
 */
export function followUpDelivery(preferred: TurnDelivery, alternate: boolean): TurnDelivery {
  if (!alternate) return preferred
  return preferred === 'steer' ? 'queue' : 'steer'
}

const DELIVERY_LABEL: Record<TurnDelivery, string> = { steer: 'Steer', queue: 'Queue' }

export interface SendAction {
  /** Accessible name of the send button. */
  label: string
  /** Tooltip: names the keys for both behaviours where both exist. */
  tooltip: string
}

/**
 * What the composer's one send button does and says. Idle it sends. While a
 * turn runs it does the user's default follow-up and names the other one's
 * key, except on a provider that cannot steer, where it always queues.
 */
export function sendAction(
  provider: string | undefined | null,
  running: boolean,
  preferred: TurnDelivery,
  sessionCanSteer?: boolean,
): SendAction {
  if (!running) return { label: 'Send', tooltip: 'Send (Enter) · Newline (Shift+Enter)' }
  if (!canSteer(provider, sessionCanSteer)) {
    return {
      label: 'Queue',
      tooltip: `Queue (Enter): ${cannotSteerName(provider)} cannot take a message mid-turn, so it runs after this turn`,
    }
  }
  const other = followUpDelivery(preferred, true)
  return {
    label: DELIVERY_LABEL[preferred],
    tooltip: `${DELIVERY_LABEL[preferred]} (Enter) · ${DELIVERY_LABEL[other]} (⌥Enter)`,
  }
}

/** The composer placeholder while a turn runs; it follows the default too. */
export function runningPlaceholder(
  provider: string | undefined | null,
  preferred: TurnDelivery,
  sessionCanSteer?: boolean,
): string {
  if (!canSteer(provider, sessionCanSteer)) return 'Queue a follow-up'
  return preferred === 'queue' ? 'Queue a follow-up, or ⌥Enter to steer' : 'Steer the agent, or ⌥Enter to queue'
}

/**
 * Does an accepted send start a provider turn of its own, one the registry
 * waits on a `turn.completed` for? A steer joins the running turn and does
 * not: Codex steers into it, and Claude reads it at the next tool boundary,
 * so six steers end in ONE result (measured 2026-10-02). Counting each one
 * left the chat "busy" for good and refused every profile switch. A queued
 * message does count: it becomes its own turn once the running one ends.
 * `provider` stays in the signature for callers and a provider that differs.
 */
export function startsOwnProviderTurn(
  _provider: string,
  midTurn: boolean,
  delivery: TurnDelivery | undefined,
): boolean {
  return !midTurn || delivery === 'queue'
}

/**
 * A queued message leaving the queue. `started`: it is now running as its own
 * turn. `promoted`: it was steered into the running turn. `cancelled`: the
 * user took it back. `dropped`: the session stopped before it could run.
 * `failed`: it left as `started` but could not start; it stays listed as
 * failed until the user cancels it, and the queue behind it is held.
 */
export type QueuedTurnExit = 'started' | 'promoted' | 'cancelled' | 'dropped' | 'failed'

/**
 * The registry counted a queued message as an outstanding turn when it was
 * accepted. Taking it out of the queue releases that count when no
 * `turn.completed` will ever arrive for it: cancelled, or promoted into the
 * running turn as a steer, on every provider. A promoted Claude message that
 * misses that turn's last tool step runs as a turn of its own, and the adapter
 * counts it again (`newTurn` on its `running` status). (`started` keeps the
 * count, and `dropped` is settled by the adapter's own `turn.completed`.)
 */
export function releasesOutstandingTurn(provider: string, exit: 'promoted' | 'cancelled'): boolean {
  if (exit === 'cancelled') return true
  return !startsOwnProviderTurn(provider, true, 'steer')
}

/**
 * A message the backend holds until the running turn ends. `messageId` is the
 * id of the chat row every client already shows for it (`echoMessageId` of
 * the submission's origin), so a client marks that row rather than adding one.
 */
export interface QueuedTurnSummary {
  threadId: string
  messageId: string
  /** What the user typed, for putting back in the composer on cancel. */
  text: string
  queuedAt: number
  /**
   * The queue is held after Stop or a failed or usage-limited turn: nothing starts
   * until the user resumes it (`provider:resume-queued-turns`) or cancels.
   */
  held?: boolean
  /** Why this message could not start. It never reached the agent; Cancel takes it back. */
  failed?: string
}

export type QueuedTurnActionResult =
  | { ok: true; turn: QueuedTurnSummary }
  | { ok: false; reason: 'not-found' | 'unsupported' | 'failed'; message: string }

/** Between two queued messages that start as one turn. */
export const QUEUED_BATCH_SEPARATOR = '\n\n---\n\n'

interface QueuedTurnLike {
  id?: string
  message: string
  runtimeMode?: string
  images?: unknown[]
}

/**
 * Take the messages that start together when a turn ends: the queue head and
 * every message right behind it with the same runtime mode, as ONE user turn,
 * in order. Three queued messages used to cost three turns. A message with
 * another mode waits for its own turn (its mode applies to that turn only),
 * and a slash command runs alone (the agent runs one only at the start of a
 * prompt). Each message keeps its chat row; the adapter reports `joined` as
 * `promoted` once the turn started, and puts them back at the queue's head
 * when it could not start (only the head is the failed one). Codex and the ACP agents drain through this; Claude's queue is
 * the CLI's own. Removes the taken messages from `queue`.
 */
export function takeQueuedBatch<T extends QueuedTurnLike>(queue: T[]): { turn: T; joined: T[] } | null {
  const head = queue.shift()
  if (!head) return null
  const joins = (t: T) => t.runtimeMode === head.runtimeMode && takesSenderLine(stripSenderLine(t.message))
  if (!joins(head)) return { turn: head, joined: [] }
  const joined: T[] = []
  while (queue.length > 0 && joins(queue[0])) joined.push(queue.shift()!)
  if (joined.length === 0) return { turn: head, joined }
  const images = [head, ...joined].flatMap((t) => t.images ?? [])
  return {
    turn: {
      ...head,
      message: [head.message, ...joined.map((t) => stripSenderLine(t.message))].join(QUEUED_BATCH_SEPARATOR),
      images: images.length > 0 ? images : undefined,
    },
    joined,
  }
}

/** What one turn was given, kept so a turn its signed-out account refused can be sent again. */
export interface TurnInput {
  message: string
  images?: Array<{ url: string; mimeType?: string }>
}

/** `kept` with `next` behind it, as one message; null when `next` must go alone (a slash command). */
export function joinTurnInput(kept: TurnInput, next: TurnInput): TurnInput | null {
  const batch = takeQueuedBatch<TurnInput>([
    { message: kept.message, images: kept.images },
    { message: next.message, images: next.images },
  ])
  return batch && batch.joined.length > 0 ? batch.turn : null
}

/** Why a queued message cannot be sent now, or null when it can. */
export function promoteUnavailableReason(
  provider: string | undefined | null,
  sessionCanSteer?: boolean,
): string | null {
  return canSteer(provider, sessionCanSteer)
    ? null
    : `${cannotSteerName(provider)} cannot take a message mid-turn, so this waits for the turn to end.`
}

/** Who the "cannot take a message mid-turn" copy names. */
function cannotSteerName(provider: string | undefined | null): string {
  return speaksAcp(provider) ? agentLabel(toAgentProvider(provider)) : 'This agent'
}
