/** Turns OpenCode 2.x session events into Switchboard runtime events. Pure. */
import type { TurnLimit } from '@shared/limit-resume'
import type { TurnUsage } from '@shared/spend'
import type { RuntimeEvent } from '../../../types'
import { compactingStatusId, compactionStatusText, type CompactionState } from '../../../claude-prompt-too-long'
import type { OpencodeEvent } from './event-stream'
import { SUBAGENT_TOOL_NAME } from './subagents'

export interface OpencodeError {
  type: string
  message: string
  retryAfterMs?: number
}

interface Tokens {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
}

/** A nearer retry is OpenCode's to wait out; a further one is a usage limit to the user. */
export const LIMIT_WAIT_MS = 60_000

const LIMIT_TYPES = new Set([
  'provider.free-limit',
  'provider.go-limit',
  'provider.budget-limit',
  'provider.model-budget-limit',
  'provider.chatgpt-limit',
  'provider.chatgpt-workspace-limit',
  'provider.quota',
])

/** The usage limit an error names, with its reset when the provider gave one. `at` is when it was recorded. */
export function limitOfError(error: OpencodeError | undefined, at: number): TurnLimit | null {
  if (!error) return null
  const wait = error.retryAfterMs
  const longRateLimit = error.type === 'provider.rate-limit' && wait !== undefined && wait >= LIMIT_WAIT_MS
  if (!LIMIT_TYPES.has(error.type) && !longRateLimit) return null
  return { limitClass: 'usage_limit', resetAt: wait === undefined ? null : at + wait }
}

/** What a session's events add up to within one turn. */
export class OpencodeEventMapper {
  /** Text shown so far, by message id, so an event repeated after a reconnect adds nothing. */
  private readonly texts = new Map<string, string>()
  /** Kept past the turn: a subagent's calls outlive it. */
  private readonly toolNames = new Map<string, string>()
  private compactionId = ''
  /** Switchboard's MCP server, whose tools the clients know as `switchboard_*`. */
  ownServer = ''
  private usage: TurnUsage | null = null
  /** `step.ended` does not name its model. */
  private model = ''

  constructor(private readonly threadId: string) {}

  /** The turn's usage so far, and a fresh count for the next one. */
  takeUsage(): TurnUsage | null {
    const usage = this.usage
    this.usage = null
    this.texts.clear()
    return usage
  }

  map(event: OpencodeEvent, contextSize: (model: string) => number | undefined): RuntimeEvent[] {
    const { threadId } = this
    const data = event.data
    const callId = String(data.id)
    switch (event.type) {
      case 'session.text.delta':
        return this.textDelta(textId(data), String(data.delta), 'assistant')
      case 'session.reasoning.delta':
        return this.textDelta(`${textId(data)}:thought`, String(data.delta), 'reasoning')
      case 'session.text.ended':
        return this.textEnded(textId(data), String(data.text), 'assistant')
      case 'session.reasoning.ended':
        return this.textEnded(`${textId(data)}:thought`, String(data.text ?? ''), 'reasoning')
      case 'session.tool.input.started':
        this.toolNames.set(callId, this.displayName(String(data.name)))
        return []
      case 'session.tool.called': {
        const name = this.toolNames.get(callId) ?? 'tool'
        // The question card shows it.
        if (name === 'question') return []
        return [
          {
            type: 'tool.started',
            threadId,
            toolId: callId,
            toolName: name === 'subagent' ? SUBAGENT_TOOL_NAME : name,
            input: data.input ?? null,
          },
        ]
      }
      case 'session.tool.success': {
        const name = this.toolNames.get(callId)
        if (name === 'question') return []
        // It goes on after its call. The clients know a started subagent by these words.
        const output = name === 'subagent' ? 'Async agent launched.' : textOf(data.content)
        const writtenPaths = filesOf(data.metadata)
        return [
          {
            type: 'tool.completed',
            threadId,
            toolId: callId,
            ...(output ? { output } : {}),
            ...(writtenPaths.length > 0 ? { writtenPaths } : {}),
            ...(nonZeroExit(data.metadata) ? { isError: true } : {}),
          },
        ]
      }
      case 'session.compaction.started':
        this.compactionId = compactingStatusId(String(data.inputID ?? event.id))
        return this.compaction({})
      case 'session.compaction.ended':
        return this.compaction({ result: 'success' })
      case 'session.compaction.failed':
        return this.compaction({ result: 'failed', error: (data.error as OpencodeError | undefined)?.message })
      case 'session.tool.failed':
        if (this.toolNames.get(callId) === 'question') return []
        return [
          {
            type: 'tool.completed',
            threadId,
            toolId: callId,
            output: (data.error as OpencodeError | undefined)?.message ?? 'The tool failed.',
            isError: true,
          },
        ]
      case 'session.step.started': {
        const ref = data.model as { providerID: string; id: string }
        this.model = `${ref.providerID}/${ref.id}`
        return []
      }
      case 'session.step.ended': {
        const tokens = data.tokens as Tokens
        this.addUsage(tokens, data.cost)
        return [
          {
            type: 'context_window',
            threadId,
            usedTokens: tokens.input + tokens.cache.read + tokens.cache.write + tokens.output + tokens.reasoning,
            maxTokens: contextSize(this.model) ?? null,
          },
        ]
      }
      default:
        return []
    }
  }

  private displayName(name: string): string {
    const own = this.ownServer && name.startsWith(`${this.ownServer}_`)
    return own ? `switchboard${name.slice(this.ownServer.length)}` : name
  }

  private compaction(end: Pick<CompactionState, 'result' | 'error'>): RuntimeEvent[] {
    const { threadId, compactionId: id } = this
    if (!id) return []
    if (end.result) this.compactionId = ''
    return [
      { type: 'status', threadId, status: 'running', compacting: !end.result },
      { type: 'content', threadId, messageId: id, text: compactionStatusText({ id, ...end }), streamKind: 'reasoning' },
    ]
  }

  /** The turn ended inside a compaction, which never says so itself. */
  endCompaction(): RuntimeEvent[] {
    return this.compaction({ result: 'failed', error: 'Stopped.' })
  }

  get compacting(): boolean {
    return this.compactionId !== ''
  }

  private textDelta(messageId: string, delta: string, streamKind: 'assistant' | 'reasoning'): RuntimeEvent[] {
    if (!delta) return []
    this.texts.set(messageId, (this.texts.get(messageId) ?? '') + delta)
    return [{ type: 'content', threadId: this.threadId, messageId, text: delta, append: true, streamKind }]
  }

  /** The whole text, sent again only when a delta was missed. */
  private textEnded(messageId: string, text: string, streamKind: 'assistant' | 'reasoning'): RuntimeEvent[] {
    if (!text || this.texts.get(messageId) === text) return []
    this.texts.set(messageId, text)
    return [{ type: 'content', threadId: this.threadId, messageId, text, streamKind }]
  }

  private addUsage(tokens: Tokens, cost: unknown): void {
    const u = (this.usage ??= { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })
    if (this.model) u.model = this.model
    u.inputTokens += tokens.input
    u.outputTokens += tokens.output + tokens.reasoning
    u.cacheReadTokens += tokens.cache.read
    u.cacheWriteTokens += tokens.cache.write
    if (typeof cost === 'number') u.costUsd = (u.costUsd ?? 0) + cost
  }
}

const textId = (data: OpencodeEvent['data']): string => `${data.assistantMessageID}:${data.ordinal ?? 0}`

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .flatMap((c: { type?: string; text?: string }) => (c.type === 'text' && c.text ? [c.text] : []))
    .join('\n')
}

function filesOf(metadata: unknown): string[] {
  const files = (metadata as { files?: Array<{ file?: unknown }> } | undefined)?.files
  return Array.isArray(files) ? files.flatMap((f) => (typeof f.file === 'string' ? [f.file] : [])) : []
}

function nonZeroExit(metadata: unknown): boolean {
  const exit = (metadata as { exit?: unknown } | undefined)?.exit
  return typeof exit === 'number' && exit !== 0
}
