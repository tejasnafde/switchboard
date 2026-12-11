/**
 * Thinking is a message with `reasoning` set and its text in `content`. It is
 * never a reply: every reader that treats assistant text as the agent's
 * answer (handoff preamble, transcript rebuild, a client that does not ask
 * for it) drops it with `withoutReasoning`.
 */
import type { ChatMessage } from './types'

/** A history load with `reasoning: true` keeps thinking rows; without it they are left out. */
export const HISTORY_REASONING_CAPABILITY = 'history_reasoning_v1'

export function isReasoningMessage(message: Pick<ChatMessage, 'reasoning'>): boolean {
  return message.reasoning !== undefined
}

export function withoutReasoning<T extends Pick<ChatMessage, 'reasoning'>>(messages: T[]): T[] {
  return messages.some(isReasoningMessage) ? messages.filter((message) => !isReasoningMessage(message)) : messages
}

/**
 * Switchboard's own notices (resume retries, compaction) travel on the
 * reasoning stream with a `sys_` id. They are notices, not thinking.
 */
export function isReasoningNoticeId(messageId: string): boolean {
  return messageId.startsWith('sys_')
}

/** Whole seconds, at least 1, then minutes: "6s", "1m 15s". */
export function wholeDuration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`
}

export function thoughtLabel(durationMs: number | undefined): string {
  return durationMs === undefined ? 'Thought' : `Thought for ${wholeDuration(durationMs)}`
}
