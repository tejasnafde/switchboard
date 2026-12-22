/**
 * What a CLIENT tells the backend it can handle, the mirror of the backend's
 * own `BACKEND_CAPABILITIES` in `ws-protocol.ts`.
 *
 * A backend update reaches phones that were installed months earlier, so a new
 * event cannot assume a reader. An event listed here is sent only to a client
 * that names its capability in the `hello` frame; every other client never
 * sees it and keeps working as it did before the backend grew the event.
 *
 * This exists because `hub.children-changed` broke it. Android 0.5.25 had no
 * case for the type, so its feed reducer drew one "Unsupported runtime event"
 * card per event, each with a fresh id, and a hub parent with open children
 * grew that feed without bound until the app died. Gating the event at the
 * host protects every phone already in a pocket, with no store release.
 *
 * Adding one: name the capability, map the event types it covers, and have
 * each client advertise it in the same release that learns to read them.
 */

import { ProviderChannels } from './ipc-channels'

/** The `hello` frame's `capabilities`. A client advertises what it reads. */
export const CLIENT_CAPABILITIES = [
  /** The client consumes `hub.children-changed` (it re-reads the parent's view)
   *  and will not draw it as a row in the chat. Without it the backend sends
   *  the event to nobody on that connection; the client still sees a parent's
   *  children when it opens the hub, it just does not learn of a change live. */
  'hub_children_events_v1',
  /** The client reads `chat-move:changed` (a move's progress). Without it the
   *  backend sends it nobody on that connection; the list still shows where a
   *  chat went on its next read. */
  'chat_move_events_v1',
  /** The client reads `subagent.tasks` (a Claude chat's task list) and will not
   *  draw it as a row. Without it the backend sends it nobody on that
   *  connection; the client reads the tree with `provider:subagent-tree`. */
  'subagent_tree_events_v1',
] as const

export type ClientCapability = (typeof CLIENT_CAPABILITIES)[number]

/** Runtime event types (`provider:event`) that need a client capability. */
const GATED_EVENT_TYPES: ReadonlyMap<string, ClientCapability> = new Map([
  ['hub.children-changed', 'hub_children_events_v1' as ClientCapability],
  ['subagent.tasks', 'subagent_tree_events_v1' as ClientCapability],
])

/** Whole event channels that need a client capability. */
const GATED_CHANNELS: ReadonlyMap<string, ClientCapability> = new Map([
  ['chat-move:changed', 'chat_move_events_v1' as ClientCapability],
])

/**
 * The capability an event frame needs, or undefined when every client may have
 * it. Taken from the frame's own arguments, so the host gates one event type
 * on a channel that carries many.
 */
export function eventCapability(channel: string, args: readonly unknown[]): ClientCapability | undefined {
  const byChannel = GATED_CHANNELS.get(channel)
  if (byChannel) return byChannel
  if (channel !== ProviderChannels.EVENT) return undefined
  const event = args[0]
  if (typeof event !== 'object' || event === null) return undefined
  const type = (event as { type?: unknown }).type
  return typeof type === 'string' ? GATED_EVENT_TYPES.get(type) : undefined
}

/** Whether a client advertising `capabilities` may receive a frame needing `gate`. */
export function clientAllowsEvent(capabilities: readonly string[], gate: string | undefined): boolean {
  return gate === undefined || capabilities.includes(gate)
}

/**
 * A client's advertised list off the wire: strings only, deduplicated, and
 * bounded so a frame cannot grow the host's per-connection state. A malformed
 * list reads as none, which is what an older client already sends.
 */
export const CLIENT_CAPABILITIES_MAX = 64

export function decodeClientCapabilities(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const names = value.filter((item): item is string => typeof item === 'string')
  return names.length === 0 ? undefined : [...new Set(names)].slice(0, CLIENT_CAPABILITIES_MAX)
}
