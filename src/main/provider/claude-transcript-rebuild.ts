/**
 * Rebuild a Claude transcript from Switchboard's own history.
 *
 * Claude Code deletes a session JSONL after `cleanupPeriodDays` (30 by
 * default), so a chat older than that cannot resume: its session id has no
 * transcript left. The SQLite mirror still holds every turn and is then the
 * only copy, so this writes those turns back out in the shape the CLI reads
 * and the chat keeps resuming its own session id.
 *
 * Rules:
 * - Only ever CREATES a file (`wx`). A transcript that exists is the truth.
 * - The stored history is read, never changed.
 * - Each line's text is the stored text, byte for byte, so a later load
 *   pairs the line with its row instead of showing the turn twice.
 * - Every `tool_use` is followed at once by its `tool_result`, so the pairs
 *   the API requires cannot come apart. A subagent's own steps are left
 *   out: its Agent call's result already holds them. Images are left out: base64 in a
 *   transcript is megabytes, and the row that holds them still shows them.
 */
import { randomUUID } from 'crypto'
import { mkdirSync, writeFileSync } from 'fs'
import { dirname } from 'path'
import type { ChatMessage, ToolCall } from '@shared/types'
import { withoutReasoning } from '@shared/reasoning'
import { claudeSessionResumePath } from './claude-session-migrate'
import { createMainLogger } from '../logger'

const log = createMainLogger('provider:claude:rebuild')

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Claude Code reads cost from `usage`; a rebuilt turn costs nothing. */
const NO_USAGE = {
  input_tokens: 0,
  output_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
}

/**
 * A line's uuid is the row's id when the row looks like a Claude event id, so
 * "Fork from here" still anchors on it. Any other id gets a fresh uuid and the
 * row pairs by text and time instead. A UUID-shaped id Switchboard minted
 * itself passes too; that only means a fork can anchor on a line no real
 * Claude session ever held, which is what the rebuilt file is anyway.
 */
function lineUuid(messageId: string): string {
  return UUID_RE.test(messageId) ? messageId : randomUUID()
}

/** The parser stores a tool input as pretty JSON; anything else is unusable. */
function toolInput(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    // eslint-disable-next-line no-restricted-syntax -- a tool input that is not JSON is ordinary, and one log line per call would bury the real ones
  } catch {
    // Not JSON. The call still has to carry something the model can read.
  }
  return { input: raw }
}

function toolResultBlock(call: ToolCall): Record<string, unknown> {
  return {
    type: 'tool_result',
    tool_use_id: call.id,
    // `||`, not `??`: a call stored with no output at all is an empty string,
    // and an empty content block is not a legal API message.
    content: call.output || '(result not recorded)',
    ...(call.isError ? { is_error: true } : {}),
  }
}

/**
 * `messages` as Claude Code JSONL lines. Empty when nothing is replayable.
 * Deterministic apart from the uuids of lines that have no Claude event id.
 */
export function buildClaudeTranscript(
  messages: ReadonlyArray<ChatMessage>,
  opts: { sessionId: string; cwd: string },
): string {
  const lines: string[] = []
  let parentUuid: string | null = null
  // Claude Code reads one API message out of the run of assistant lines that
  // share a `message.id`, which is how it writes a turn's own lines. User
  // lines need no such pairing: the CLI's own transcripts hold runs of them
  // (a tool_result line and the message typed while the tool ran).
  let assistantMessageId: string | null = null
  // An API request cannot open on the agent, so nothing is written until the
  // first user line. ponytail: a user row with no text of its own (an image
  // on its own) is skipped rather than given a placeholder, because a line
  // whose text is not the row's text shows the turn twice after the merge.
  // The agent then sees the reply without its question; carrying images
  // through the rebuild is the fix, not a placeholder.
  let started = false

  const push = (uuid: string, event: Record<string, unknown>): void => {
    lines.push(
      JSON.stringify({
        parentUuid,
        isSidechain: false,
        ...event,
        uuid,
        userType: 'external',
        cwd: opts.cwd,
        sessionId: opts.sessionId,
      }),
    )
    parentUuid = uuid
  }

  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'assistant') continue
    const timestamp = new Date(message.timestamp).toISOString()
    if (message.role === 'user') {
      if (!message.content) continue
      assistantMessageId = null
      started = true
      push(lineUuid(message.id), { type: 'user', message: { role: 'user', content: message.content }, timestamp })
      continue
    }
    // A subagent's own text and calls ran inside its Agent call, whose
    // result already carries what it found; as parent lines they would be
    // calls the parent never made.
    if (!started || message.parentToolCallId) continue
    const calls = (message.toolCalls ?? []).filter((call) => !call.parentToolCallId)
    const content: Array<Record<string, unknown>> = []
    if (message.content) content.push({ type: 'text', text: message.content })
    for (const call of calls) {
      content.push({ type: 'tool_use', id: call.id, name: call.name, input: toolInput(call.input) })
    }
    // An assistant message with no content at all is not a legal API message.
    if (content.length === 0) continue
    assistantMessageId ??= `msg_rebuilt_${lines.length}`
    push(lineUuid(message.id), {
      type: 'assistant',
      message: {
        id: assistantMessageId,
        type: 'message',
        role: 'assistant',
        content,
        stop_reason: calls.length > 0 ? 'tool_use' : null,
        stop_sequence: null,
        usage: NO_USAGE,
      },
      timestamp,
    })
    if (calls.length === 0) continue
    assistantMessageId = null
    push(randomUUID(), { type: 'user', message: { role: 'user', content: calls.map(toolResultBlock) }, timestamp })
  }

  return lines.length > 0 ? `${lines.join('\n')}\n` : ''
}

/**
 * Write the rebuilt transcript where `--resume` reads it. False when there is
 * nothing to replay, when a transcript is already there, or on an IO error:
 * the caller then falls back to a new session with the history as context.
 */
export function writeClaudeTranscript(opts: {
  messages: ReadonlyArray<ChatMessage>
  sessionId: string
  cwd: string
  dir: string
}): boolean {
  // A thinking block needs the signature only Claude wrote; text alone would be a reply.
  const content = buildClaudeTranscript(withoutReasoning([...opts.messages]), {
    sessionId: opts.sessionId,
    cwd: opts.cwd,
  })
  if (!content) {
    log.info(`nothing to rebuild for session ${opts.sessionId}`)
    return false
  }
  const path = claudeSessionResumePath(opts.dir, opts.sessionId, opts.cwd)
  try {
    mkdirSync(dirname(path), { recursive: true })
    // `wx` is the whole guard against overwriting a transcript that exists.
    writeFileSync(path, content, { flag: 'wx', mode: 0o600 })
    log.info(`rebuilt transcript ${path} (${content.length} bytes)`)
    return true
  } catch (err) {
    const code = (err as { code?: string }).code
    log.warn(`could not rebuild transcript ${path}: ${code ?? String(err)}`)
    return false
  }
}
