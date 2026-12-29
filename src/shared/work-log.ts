/**
 * The work log of a turn: its tool calls read as steps, with a one-line
 * summary per group. Pure, shared by the desktop timeline and the phones.
 * Thinking rows are in `reasoning.ts`.
 */
import type { ToolCall } from './types'
import { toolKindOf } from './tool-results'
import { wholeDuration } from './reasoning'

/** "0.1s" under ten seconds, then "41s", "2m 5s". Empty when unknown. */
export function stepDurationLabel(durationMs: number | undefined): string {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return ''
  if (durationMs < 10_000) return `${Math.max(0.1, durationMs / 1000).toFixed(1)}s`
  return wholeDuration(durationMs)
}

export type ToolCallStatus = 'running' | 'completed' | 'error'

/**
 * A call's state. One with a result, or one recorded as done, is finished even
 * when its output is empty. One with neither is running only while its turn is
 * live: a stored call that never got a result did not run on after a reload.
 */
export function toolCallStatus(call: ToolCall, liveTurn: boolean): ToolCallStatus {
  if (call.isError || call.status === 'error') return 'error'
  if (call.status === 'completed' || call.output !== undefined) return 'completed'
  return liveTurn ? 'running' : 'completed'
}

type Clause =
  | 'search'
  | 'read'
  | 'edit'
  | 'command'
  | 'web'
  | 'agent'
  | 'child'
  | 'message'
  | 'agents'
  | 'chat'
  | 'load'
  | 'other'

const SWITCHBOARD_TOOL = /^(?:mcp__switchboard__|switchboard[_:])(\w+)$/

function parsedInput(call: ToolCall): unknown {
  try {
    return JSON.parse(call.input)
  } catch {
    return call.input
  }
}

function record(input: unknown): Record<string, unknown> {
  return input !== null && typeof input === 'object' ? (input as Record<string, unknown>) : {}
}

function firstString(o: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = o[key]
    if (typeof value === 'string' && value) return value
  }
  return undefined
}

/** The files a patch names (`*** Update File: a.ts`). */
function patchFiles(text: string): string[] {
  return [...text.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map((match) => match[1].trim())
}

/** What one call counts as: its clause and the key that makes two calls one item. */
function countOf(call: ToolCall): { clause: Clause; key: string; weight: number } {
  const input = parsedInput(call)
  const o = record(input)
  const hub = SWITCHBOARD_TOOL.exec(call.name)?.[1]
  const args = o.arguments !== undefined ? record(o.arguments) : o
  if (hub === 'start_children') {
    const children = Array.isArray(args.tasks) ? args.tasks.length : 1
    return { clause: 'child', key: call.id, weight: Math.max(1, children) }
  }
  if (hub === 'start_chat') return { clause: 'child', key: call.id, weight: 1 }
  if (hub === 'send_agent_message' || hub === 'send_to_chat') return { clause: 'message', key: call.id, weight: 1 }
  if (hub === 'list_agents') return { clause: 'agents', key: hub, weight: 1 }
  if (hub === 'read_chat' || hub === 'read_child') {
    return { clause: 'chat', key: JSON.stringify(args.chat ?? args.childId ?? call.id), weight: 1 }
  }
  if (call.name === 'ToolSearch') {
    const named = /^select:(.+)$/.exec(firstString(o, ['query']) ?? '')?.[1]
    return { clause: 'load', key: call.id, weight: named ? named.split(',').length : 1 }
  }
  switch (toolKindOf(call.name)) {
    case 'search':
      return {
        clause: 'search',
        key: firstString(o, ['pattern', 'query', 'regex', 'glob']) ?? call.id,
        weight: 1,
      }
    case 'read':
      return { clause: 'read', key: firstString(o, ['file_path', 'path', 'filePath', 'file']) ?? call.id, weight: 1 }
    case 'edit':
    case 'write': {
      const files = typeof input === 'string' ? patchFiles(input) : patchFiles(firstString(o, ['patch', 'input']) ?? '')
      if (files.length > 0) return { clause: 'edit', key: files.join('\0'), weight: files.length }
      return { clause: 'edit', key: firstString(o, ['file_path', 'path', 'filePath', 'file']) ?? call.id, weight: 1 }
    }
    case 'command':
      return { clause: 'command', key: call.id, weight: 1 }
    case 'web':
      return { clause: 'web', key: call.id, weight: 1 }
    case 'agent':
      return { clause: 'agent', key: call.id, weight: 1 }
    default:
      return { clause: 'other', key: call.id, weight: 1 }
  }
}

const WORDS: Record<Exclude<Clause, 'agents'>, { verb: string; one: string; many: string }> = {
  search: { verb: 'searched', one: 'pattern', many: 'patterns' },
  read: { verb: 'read', one: 'file', many: 'files' },
  edit: { verb: 'edited', one: 'file', many: 'files' },
  command: { verb: 'ran', one: 'command', many: 'commands' },
  web: { verb: 'fetched', one: 'page', many: 'pages' },
  agent: { verb: 'ran', one: 'subagent', many: 'subagents' },
  child: { verb: 'started', one: 'child chat', many: 'child chats' },
  message: { verb: 'sent', one: 'message', many: 'messages' },
  chat: { verb: 'read', one: 'chat', many: 'chats' },
  load: { verb: 'loaded', one: 'tool', many: 'tools' },
  other: { verb: 'used', one: 'tool', many: 'tools' },
}

export interface WorkSummary {
  /** "Read 2 files, edited 2, ran 2 commands". Empty for no calls. */
  text: string
  /** Failed calls no later run of the same step passed. */
  failed: number
  /** "14 passed on retry", "Passed on retry", "2 steps passed on retry": failures a retry fixed. */
  retried?: string
}

const RETRY_INPUT_KEYS = ['command', 'cmd', 'file_path', 'path', 'filePath', 'pattern', 'query', 'url']

/** What makes two calls the same step, so the second is a retry of the first: the tool and its main input. */
function retryKey(call: ToolCall): string {
  const o = record(parsedInput(call))
  for (const key of RETRY_INPUT_KEYS) {
    const value = o[key]
    if (typeof value === 'string' && value) return `${call.name}\0${value}`
    if (Array.isArray(value) && value.length > 0) return `${call.name}\0${value.join(' ')}`
  }
  return `${call.name}\0${call.input}`
}

/** The test count a runner printed ("Tests  14 passed (14)", "14 passed in 2.1s"); the last one wins. */
function passedCount(output: string | undefined): number | null {
  if (!output) return null
  const counts = [...output.matchAll(/\b(\d+)\s+passed\b/gi)]
  return counts.length > 0 ? Number(counts[counts.length - 1][1]) : null
}

/**
 * Failures a later run of the same step passed are retried, not failed. A
 * retry still running proves nothing, and a step that failed again after
 * passing counts that last failure.
 */
function failureOutcome(calls: ToolCall[]): { failed: number; retried?: string } {
  const pending = new Map<string, number>()
  const fixedBy: ToolCall[] = []
  for (const call of calls) {
    const key = retryKey(call)
    if (call.isError || call.status === 'error') {
      pending.set(key, (pending.get(key) ?? 0) + 1)
    } else if ((call.status === 'completed' || call.output !== undefined) && pending.has(key)) {
      pending.delete(key)
      fixedBy.push(call)
    }
  }
  const failed = [...pending.values()].reduce((sum, n) => sum + n, 0)
  if (fixedBy.length === 0) return { failed }
  if (fixedBy.length > 1) return { failed, retried: `${fixedBy.length} steps passed on retry` }
  const passed = passedCount(fixedBy[0].output)
  return { failed, retried: passed === null ? 'Passed on retry' : `${passed} passed on retry` }
}

/**
 * One line for a group of calls, verbs in the order the work happened. A
 * clause drops its noun when the one before it used the same noun
 * ("read 2 files, edited 2").
 */
export function workSummary(calls: ToolCall[]): WorkSummary {
  const order: Clause[] = []
  const items = new Map<Clause, Map<string, number>>()
  for (const call of calls) {
    const { clause, key, weight } = countOf(call)
    let byKey = items.get(clause)
    if (!byKey) {
      byKey = new Map()
      items.set(clause, byKey)
      order.push(clause)
    }
    byKey.set(key, Math.max(byKey.get(key) ?? 0, weight))
  }
  let previousNoun: string | null = null
  const clauses = order.map((clause) => {
    if (clause === 'agents') {
      previousNoun = null
      return 'checked agents'
    }
    const count = [...(items.get(clause)?.values() ?? [])].reduce((sum, n) => sum + n, 0)
    const words = WORDS[clause]
    const noun = count === 1 ? words.one : words.many
    const text = noun === previousNoun ? `${words.verb} ${count}` : `${words.verb} ${count} ${noun}`
    previousNoun = noun
    return text
  })
  const text = clauses.join(', ')
  const { failed, retried } = failureOutcome(calls)
  return { text: text ? text[0].toUpperCase() + text.slice(1) : '', failed, ...(retried ? { retried } : {}) }
}
