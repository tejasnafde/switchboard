import type { ChatMessage, ToolCall, MessageImage } from '@shared/types'
import { createHash } from 'crypto'
import { visibleUserMessageText } from '@shared/provider-events'
import { stripSenderLine } from '@shared/sender-line'
import { compactSummaryText } from '@shared/synthetic-message'
import { isSubagentToolName } from '@shared/subagent-steps'

export type JsonlSource = 'claude-code' | 'codex'

/**
 * Parses JSONL session transcripts into normalized ChatMessages.
 *
 * Supports two wire formats:
 *
 * - **Claude Code** (default): `{ type: 'assistant' | 'user' | 'result',
 *   message: { content: [...] } }` - one object per line.
 *
 * - **Codex** (opt-in via `source: 'codex'`): `{ type: 'response_item',
 *   payload: { type: 'message', role: 'user'|'assistant'|'developer',
 *   content: [{ type: 'input_text'|'output_text', text: '...' }] } }`.
 *
 * Without the source param, Codex session files produced zero messages
 * because none of their event types matched - imported sessions appeared
 * empty in the sidebar. Pass `source: 'codex'` when loading a Codex file.
 */
export class JsonlParser {
  lineCount = 0
  private buffer = ''
  private onMessage: (message: ChatMessage) => void
  private source: JsonlSource
  /** Calls already emitted, so a later result can mark them (see `noteToolResults`). */
  private toolCalls = new Map<string, ToolCall>()
  /** Called when a result changes its call (an error, or a subagent's report). */
  onToolResult?: (callId: string) => void

  constructor(onMessage: (message: ChatMessage) => void, source: JsonlSource = 'claude-code') {
    this.onMessage = onMessage
    this.source = source
  }

  /** Calls whose result has not arrived yet, so a parse of later bytes can resume from them. */
  pendingToolCalls(): ToolCall[] {
    return [...this.toolCalls.values()]
  }

  /** Resume from `pendingToolCalls()` of a parse of the earlier bytes; a result then marks the cached call. */
  seedToolCalls(calls: readonly ToolCall[]): void {
    for (const call of calls) this.toolCalls.set(call.id, call)
  }

  /** Feed raw string data (may contain partial lines) */
  feed(chunk: string): void {
    this.buffer += chunk
    const lines = this.buffer.split('\n')

    // Last element is either empty (line ended with \n) or a partial line
    this.buffer = lines.pop() ?? ''
    this.lineCount += lines.length

    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      this.parseLine(trimmed)
    }
  }

  /** One complete line, without its line break. */
  line(text: string): void {
    this.lineCount += 1
    const trimmed = text.trim()
    if (trimmed) this.parseLine(trimmed)
  }

  /** Flush any remaining buffered data */
  flush(): void {
    if (this.buffer.trim()) {
      this.lineCount += 1
      this.parseLine(this.buffer.trim())
      this.buffer = ''
    }
  }

  private parseLine(line: string): void {
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(line)
    } catch {
      // Not valid JSON - skip (could be raw TUI output)
      return
    }

    const message = this.normalizeEvent(parsed)
    if (message) {
      this.onMessage(message)
    }
  }

  private normalizeEvent(event: Record<string, unknown>): ChatMessage | null {
    if (this.source === 'codex') {
      return normalizeCodexEvent(event)
    }
    const type = event.type as string | undefined

    // Prefer the JSONL line's own timestamp (Claude SDK writes ISO strings
    // at the event root) so re-parses preserve chronological order. Without
    // this every line gets stamped Date.now() at parse time and out-of-band
    // markers (e.g. the rotation pill) end up clumped before all turns.
    const rawTs = event.timestamp
    const parsedTs = typeof rawTs === 'string' ? Date.parse(rawTs) : typeof rawTs === 'number' ? rawTs : NaN
    const ts = Number.isFinite(parsedTs) ? parsedTs : Date.now()

    switch (type) {
      case 'assistant': {
        // Skip the CLI's synthetic API-error messages (rate limit etc.) - they
        // duplicate the persisted system error card on reload.
        if (event.isApiErrorMessage === true) return null
        const content = extractContent(event.message)
        const toolCalls = extractToolCalls(event.message)
        if (!content && toolCalls.length === 0) {
          // Claude Code writes each thinking block on a line of its own: a
          // thinking row, shown as "Thought" and never as the reply.
          const thinking = extractThinking(event.message)
          return thinking
            ? { id: stableId(event), role: 'assistant', content: thinking, reasoning: {}, timestamp: ts }
            : null
        }
        for (const call of toolCalls) this.toolCalls.set(call.id, call)
        return {
          id: stableId(event),
          role: 'assistant',
          content,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
          timestamp: ts,
        }
      }

      case 'user': {
        this.noteToolResults(event.message)
        // The backend's sender line went to the agent only.
        const text = stripSenderLine(extractContent(event.message))
        // The summary a /compact leaves folds into one row.
        const content = event.isCompactSummary === true ? compactSummaryText(text) : text
        const images = extractImages(event.message)
        // isMeta marks text Claude Code wrote for the model only: skill bodies,
        // image size annotations, "Continue from where you left off."
        if (images.length === 0 && (event.isMeta === true || visibleUserMessageText(content) === null)) return null
        // Skip user messages that only contain tool_result blocks (internal protocol)
        // - but keep messages that have images even without text content, so
        // historical image-only user messages reappear after reload.
        if (!content && images.length === 0 && hasOnlyToolResults(event.message)) return null
        return {
          id: stableId(event),
          role: 'user',
          content,
          images: images.length > 0 ? images : undefined,
          timestamp: ts,
        }
      }

      case 'result': {
        return {
          id: stableId(event),
          role: 'assistant',
          content: (event.result as string) ?? '',
          timestamp: ts,
        }
      }

      default:
        return null
    }
  }

  /**
   * The transcript keeps a tool's result in a later user line. An error marks
   * its call, and an Agent/Task call keeps its report, which is what its row
   * shows as the result and reads its status from. Other outputs stay out:
   * they are the bulk of a transcript and the SQLite mirror holds them.
   */
  private noteToolResults(message: unknown): void {
    if (this.toolCalls.size === 0 || !message || typeof message !== 'object') return
    const blocks = (message as { content?: unknown }).content
    if (!Array.isArray(blocks)) return
    for (const block of blocks as Array<Record<string, unknown>>) {
      if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
      const call = this.toolCalls.get(block.tool_use_id)
      if (!call) continue
      this.toolCalls.delete(block.tool_use_id)
      if (block.is_error === true) call.isError = true
      if (isSubagentToolName(call.name)) call.output = toolResultText(block.content)
      if (block.is_error === true || isSubagentToolName(call.name)) this.onToolResult?.(call.id)
    }
  }
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part: Record<string, unknown>) => (typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n')
}

function extractContent(message: unknown): string {
  if (!message || typeof message !== 'object') return ''

  const msg = message as Record<string, unknown>

  // Handle content array format: [{ type: "text", text: "..." }, ...]
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter((block: Record<string, unknown>) => block.type === 'text')
      .map((block: Record<string, unknown>) => block.text)
      .join('\n')
  }

  if (typeof msg.content === 'string') return msg.content
  return ''
}

/** The text of a line's thinking blocks; empty when the model did not show it (redacted). */
function extractThinking(message: unknown): string {
  if (!message || typeof message !== 'object') return ''
  const content = (message as Record<string, unknown>).content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block: Record<string, unknown>) => block.type === 'thinking' && typeof block.thinking === 'string')
    .map((block: Record<string, unknown>) => block.thinking as string)
    .filter((text) => text.trim())
    .join('\n\n')
}

/**
 * Reconstruct `MessageImage[]` from Claude's image content blocks.
 *
 * Claude Code JSONL stores user-attached images as:
 *   { type: 'image', source: { type: 'base64', media_type, data } }
 *
 * Without this extraction, images attached to a user message (from
 * Switchboard) would vanish on reload - only the text would come back.
 */
function extractImages(message: unknown): MessageImage[] {
  if (!message || typeof message !== 'object') return []
  const msg = message as Record<string, unknown>
  if (!Array.isArray(msg.content)) return []

  const images: MessageImage[] = []
  for (const block of msg.content as Array<Record<string, unknown>>) {
    if (block.type !== 'image') continue
    const source = block.source as Record<string, unknown> | undefined
    if (!source) continue
    if (source.type === 'base64' && typeof source.data === 'string') {
      const mimeType = typeof source.media_type === 'string' ? source.media_type : 'image/png'
      images.push({
        url: `data:${mimeType};base64,${source.data}`,
        mimeType,
      })
    } else if (source.type === 'url' && typeof source.url === 'string') {
      images.push({ url: source.url })
    }
  }
  return images
}

/** Check if a user message only contains tool_result blocks (no real user text) */
function hasOnlyToolResults(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false
  const msg = message as Record<string, unknown>
  if (!Array.isArray(msg.content)) return false
  return (
    msg.content.length > 0 &&
    msg.content.every((block: Record<string, unknown>) => block.type === 'tool_result' || block.type === 'image')
  )
}

function extractToolCalls(message: unknown): ToolCall[] {
  if (!message || typeof message !== 'object') return []

  const msg = message as Record<string, unknown>
  if (!Array.isArray(msg.content)) return []

  return msg.content
    .filter((block: Record<string, unknown>) => block.type === 'tool_use')
    .map((block: Record<string, unknown>) => ({
      id: (block.id as string) ?? generateId(),
      name: (block.name as string) ?? 'unknown',
      input: typeof block.input === 'string' ? block.input : JSON.stringify(block.input, null, 2),
    }))
}

let idCounter = 0
function generateId(): string {
  return `msg_${Date.now()}_${++idCounter}`
}

/**
 * Stable message id, taken from the JSONL line itself. MUST survive a re-parse
 * AND a file copy: rotating profile copies the session JSONL into the new
 * oauth_dir, and `load-by-id` unions it from every profile dir and dedupes by
 * id, so a synthesized id showed every message once per profile.
 *
 * `uuid`, NOT `message.id`: one assistant `message.id` spans a JSONL line per
 * content block, so keying on that would merge a turn's text, thinking and
 * tool_use into one message and drop content.
 */
function stableId(event: Record<string, unknown>): string {
  const uuid = event.uuid
  if (typeof uuid === 'string' && uuid.length > 0) return uuid
  // Claude Code JSONL has no top-level `id`; kept for other writers.
  const id = event.id
  if (typeof id === 'string' && id.length > 0) return id
  return generateId()
}

// ─── Codex event schema normalization ──────────────────────────

/**
 * Convert a Codex JSONL event to a ChatMessage, or null if the event should
 * be skipped (non-visible event types, system/developer prompts, etc).
 *
 * Codex schema (observed in ~/.codex/archived_sessions/*.jsonl):
 *   { timestamp, type: 'response_item', payload: {
 *       type: 'message',
 *       role: 'user' | 'assistant' | 'developer' | 'system',
 *       content: [{ type: 'input_text'|'output_text', text: '...' }]
 *   } }
 * Plus metadata events: session_meta, turn_context, event_msg - all skipped.
 *
 * Extracted as a pure function for unit testing.
 */
export function normalizeCodexEvent(event: Record<string, unknown>): ChatMessage | null {
  const type = event.type as string | undefined
  if (type !== 'response_item') return null

  const payload = event.payload as Record<string, unknown> | undefined
  if (!payload || payload.type !== 'message') return null

  const role = payload.role as string | undefined
  // Skip `developer` and `system` - those are prompt-injected context
  // (permissions preamble, AGENTS.md, etc.), not real conversation turns.
  if (role !== 'user' && role !== 'assistant') return null

  const text = extractCodexText(payload.content)
  const content = role === 'user' ? stripSenderLine(text) : text
  const images = role === 'user' ? extractCodexImages(payload.content) : []
  if (role === 'assistant' && !content) return null
  if (role === 'user' && images.length === 0 && (!content || visibleUserMessageText(content) === null)) return null

  // Codex timestamps are ISO strings at the event root.
  const ts = typeof event.timestamp === 'string' ? Date.parse(event.timestamp) : Date.now()

  return {
    id: stableCodexId(event),
    role: role as 'user' | 'assistant',
    content,
    images: images.length > 0 ? images : undefined,
    timestamp: Number.isFinite(ts) ? ts : Date.now(),
  }
}

function stableCodexId(event: Record<string, unknown>): string {
  const payload = event.payload as Record<string, unknown> | undefined
  const providerId = payload?.id
  if (typeof providerId === 'string' && providerId.length > 0) return providerId
  return `codex_${createHash('sha256').update(JSON.stringify(event)).digest('hex').slice(0, 24)}`
}

const CODEX_IMAGE_WRAPPER = /^<\/?image\b[^>]*>$/

function extractCodexText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .map((block: Record<string, unknown>, index: number, blocks: Array<Record<string, unknown>>) => {
      const blockType = block.type as string | undefined
      if (blockType === 'input_text' || blockType === 'output_text' || blockType === 'text') {
        if (typeof block.text !== 'string') return ''
        // Codex brackets each attached image with `<image>` / `</image>` text
        // blocks. Drop a tag only when an image block sits right next to it,
        // so a literal tag the user typed survives.
        if (
          CODEX_IMAGE_WRAPPER.test(block.text) &&
          (blocks[index + 1]?.type === 'input_image' || blocks[index - 1]?.type === 'input_image')
        )
          return ''
        return block.text
      }
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

function extractCodexImages(content: unknown): MessageImage[] {
  if (!Array.isArray(content)) return []
  const images: MessageImage[] = []
  for (const block of content as Array<Record<string, unknown>>) {
    if (block.type !== 'input_image') continue
    const imageUrl = block.image_url
    const url =
      typeof imageUrl === 'string'
        ? imageUrl
        : imageUrl && typeof imageUrl === 'object' && typeof (imageUrl as Record<string, unknown>).url === 'string'
          ? ((imageUrl as Record<string, unknown>).url as string)
          : typeof block.url === 'string'
            ? block.url
            : null
    if (!url) continue
    const mimeMatch = /^data:([^;,]+)[;,]/.exec(url)
    images.push({
      url,
      ...(mimeMatch ? { mimeType: mimeMatch[1] } : {}),
    })
  }
  return images
}
