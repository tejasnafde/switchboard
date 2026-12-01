/**
 * How a chat shows agent and account switches. One switch stores up to three
 * system rows (the agent switch, the account rotation, and later the context
 * handoff); the timeline shows them as ONE row placed before the next user
 * message, and nothing while no message was sent after the switch. Display
 * only: the stored markers stay as they are, so search, export and the
 * handoff preamble keep reading them. Ported to Android as `SwitchRows.kt`,
 * both checked against `tests/fixtures/switch-row-cases.json`.
 */
import { CONTEXT_HANDOFF_MARKER_PREFIX, parseRotationMarker } from './rotation-marker'

/**
 * Display-only content of a folded row: callers put it in place of the last
 * marker of the fold, and `systemRowView` shows the text after it. Never stored.
 */
export const SWITCH_ROW_PREFIX = '[[sb:switch-row]]'

/** What an account name says when the marker did not record a real one. */
export const UNKNOWN_ACCOUNT = 'another account'

// Fallback names older writers stored when the instance was not known.
const UNKNOWN_ACCOUNT_NAMES = new Set(['', 'previous instance', 'its account'])

const PROFILE_RESTART_SUFFIX = ' profile restarted with visible history'

export interface SwitchEntry {
  role: string
  content: string
}

/** The net change of the switches between two user messages. */
export interface SwitchFold {
  fromAgent: string | null
  toAgent: string | null
  fromAccount: string | null
  toAccount: string | null
  /** The agent in use when only the account changed, when it is known. */
  agent: string | null
  /** A context handoff marker says the earlier chat was replayed. */
  contextSent: boolean
}

/** Per entry: show it as it is, hide it, or show this text in its place. */
export type SwitchRowDecision = 'keep' | 'hide' | { text: string }

export interface SwitchRowPlan {
  decisions: SwitchRowDecision[]
  /** The switch after the last user message, when it changes something. */
  pending: SwitchFold | null
}

export interface SwitchRowOptions {
  /** The display name of a stored instance id, when the caller knows it. */
  resolveAccount?: (nameOrId: string) => string | undefined
  /** The chat's current agent label, for an account switch with no agent marker. */
  currentAgent?: string | null
}

type SwitchMarker =
  | { kind: 'agent' | 'instance' | 'handoff'; from: string; to: string }
  | { kind: 'restart'; agent: string }

function parseSwitchMarker(content: string): SwitchMarker | null {
  const marker = parseRotationMarker(content)
  if (marker && (marker.kind === 'agent' || marker.kind === 'instance' || marker.kind === 'handoff'))
    return { kind: marker.kind, from: marker.fromName, to: marker.toName }
  if (content.startsWith(CONTEXT_HANDOFF_MARKER_PREFIX)) {
    const rest = content.slice(CONTEXT_HANDOFF_MARKER_PREFIX.length).trim()
    return {
      kind: 'restart',
      agent: rest.endsWith(PROFILE_RESTART_SUFFIX) ? rest.slice(0, -PROFILE_RESTART_SUFFIX.length) : '',
    }
  }
  return null
}

export function isSwitchMarker(content: string): boolean {
  return parseSwitchMarker(content) !== null
}

/** A stored account name or instance id as the name the user knows. */
export function resolveAccountName(nameOrId: string, resolve?: (nameOrId: string) => string | undefined): string {
  const name = nameOrId.trim()
  if (UNKNOWN_ACCOUNT_NAMES.has(name)) return UNKNOWN_ACCOUNT
  return resolve?.(name) || name
}

function withAccount(agent: string | null, account: string | null): string {
  return [agent, account].filter(Boolean).join(' · ')
}

const CONTEXT_SUFFIX = ' · earlier chat sent as context'

export function agentChanged(fold: SwitchFold): boolean {
  return fold.fromAgent !== null && fold.toAgent !== null && fold.fromAgent !== fold.toAgent
}

export function accountChanged(fold: SwitchFold): boolean {
  return fold.fromAccount !== null && fold.toAccount !== null && fold.fromAccount !== fold.toAccount
}

/** The folded row's text, or null when the switches cancel out. */
export function switchRowText(fold: SwitchFold): string | null {
  const context = fold.contextSent ? CONTEXT_SUFFIX : ''
  if (agentChanged(fold)) {
    return `⇄ Switched to ${withAccount(fold.toAgent, fold.toAccount)} (from ${withAccount(fold.fromAgent, fold.fromAccount)})${context}`
  }
  if (accountChanged(fold)) {
    const agent = fold.agent ? `${fold.agent} · ` : ''
    return `⇄ Switched account: ${agent}${fold.fromAccount} → ${fold.toAccount}${context}`
  }
  if (fold.contextSent && fold.agent) return `⇄ Earlier chat sent to ${fold.agent} as context`
  return null
}

/** The line above the composer while a switch waits for the next message. */
export function switchHintText(agent: string, account: string | null, withContext: boolean): string {
  return `⇄ Next message goes to ${withAccount(agent, account)}${withContext ? ', with this chat as context' : ''}`
}

interface Group {
  markers: number[]
  userIndex: number | null
}

/**
 * The one rule over a message list (oldest first). Every switch marker
 * between two user messages folds into the last one of them before the
 * later user message; the switches after the last user message are hidden
 * and returned as `pending`. A handoff marker right after a user message
 * belongs to that message: the live echo can append it after the bubble.
 */
export function planSwitchRows(entries: ReadonlyArray<SwitchEntry>, opts: SwitchRowOptions = {}): SwitchRowPlan {
  const parsed = entries.map((e) => (e.role === 'system' ? parseSwitchMarker(e.content) : null))
  const decisions: SwitchRowDecision[] = entries.map((_, i) => (parsed[i] ? 'hide' : 'keep'))

  const groups: Group[] = []
  let current: Group = { markers: [], userIndex: null }
  entries.forEach((entry, i) => {
    const marker = parsed[i]
    if (marker) {
      const previous = groups[groups.length - 1]
      const lateHandoff =
        (marker.kind === 'handoff' || marker.kind === 'restart') &&
        current.markers.length === 0 &&
        previous?.userIndex === i - 1
      if (lateHandoff) previous.markers.push(i)
      else current.markers.push(i)
    } else if (entry.role === 'user') {
      current.userIndex = i
      groups.push(current)
      current = { markers: [], userIndex: null }
    }
  })
  groups.push(current)

  // The agent in use at each group, for an account-only switch: the last
  // agent switched to before it, else the first agent switched away from
  // after it, else the chat's current agent.
  const firstFrom = parsed.find((m) => m?.kind === 'agent' || m?.kind === 'handoff') as
    | Extract<SwitchMarker, { from: string }>
    | undefined
  let agentNow: string | null = firstFrom?.from ?? opts.currentAgent ?? null

  let pending: SwitchFold | null = null
  for (const group of groups) {
    if (group.markers.length === 0) continue
    const fold: SwitchFold = {
      fromAgent: null,
      toAgent: null,
      fromAccount: null,
      toAccount: null,
      agent: agentNow,
      contextSent: false,
    }
    let handoff: { from: string; to: string } | null = null
    const accounts: Array<{ at: number; from: string; to: string }> = []
    for (const i of group.markers) {
      const m = parsed[i]!
      if (m.kind === 'restart') {
        fold.contextSent = true
        if (m.agent) fold.agent = m.agent
      } else if (m.kind === 'agent') {
        fold.fromAgent ??= m.from
        fold.toAgent = m.to
      } else if (m.kind === 'instance') {
        accounts.push({ at: i, from: m.from, to: m.to })
      } else {
        fold.contextSent = true
        handoff ??= { from: m.from, to: m.to }
      }
    }
    // Across an agent switch, the old account is the one in use before the
    // first agent marker and the new one is the one chosen after the last.
    const agentAt = group.markers.filter((i) => parsed[i]!.kind === 'agent')
    const split = agentAt.length > 0 && fold.fromAgent !== fold.toAgent
    const fromAccount = split ? accounts.find((a) => a.at < agentAt[0]) : accounts[0]
    const toAccount = split ? [...accounts].reverse().find((a) => a.at > agentAt[agentAt.length - 1]) : accounts.at(-1)
    if (fromAccount) fold.fromAccount = resolveAccountName(fromAccount.from, opts.resolveAccount)
    if (toAccount) fold.toAccount = resolveAccountName(toAccount.to, opts.resolveAccount)
    // A window that starts after the agent switch still has the handoff's names.
    if (fold.fromAgent === null && handoff) {
      fold.fromAgent = handoff.from
      fold.toAgent = handoff.to
    }
    if (fold.toAgent !== null) agentNow = fold.toAgent
    if (agentChanged(fold)) fold.agent = fold.toAgent

    if (group.userIndex === null) {
      pending = agentChanged(fold) || accountChanged(fold) ? fold : null
      continue
    }
    const text = switchRowText(fold)
    if (!text) continue
    const before = group.markers.filter((i) => i < group.userIndex!)
    const at = before.length > 0 ? before[before.length - 1] : group.markers[0]
    decisions[at] = { text }
  }
  return { decisions, pending }
}

/** `items` as the timeline shows them, with each fold's row in place of its last marker. */
export function applySwitchRows<T>(
  items: ReadonlyArray<T>,
  entry: (item: T) => SwitchEntry,
  replace: (item: T, rowContent: string) => T,
  opts: SwitchRowOptions = {},
): T[] {
  const { decisions } = planSwitchRows(items.map(entry), opts)
  if (decisions.every((d) => d === 'keep')) return items as T[]
  const out: T[] = []
  items.forEach((item, i) => {
    const d = decisions[i]
    if (d === 'keep') out.push(item)
    else if (d !== 'hide') out.push(replace(item, `${SWITCH_ROW_PREFIX} ${d.text}`))
  })
  return out
}
