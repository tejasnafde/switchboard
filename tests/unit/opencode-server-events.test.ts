import { describe, expect, it } from 'vitest'
import type { OpencodeEvent } from '../../src/main/provider/adapters/opencode/server/event-stream'
import { limitOfError, OpencodeEventMapper } from '../../src/main/provider/adapters/opencode/server/events'
import free429 from '../fixtures/opencode-v2/limit-free429.json'
import shell from '../fixtures/opencode-v2/turn-shell-allow.json'
import text from '../fixtures/opencode-v2/turn-text.json'

// Recorded from OpenCode 2.6.7.
const events = (sample: unknown) => sample as OpencodeEvent[]
const mapAll = (sample: unknown, mapper = new OpencodeEventMapper('t')) =>
  events(sample).flatMap((event) => mapper.map(event, () => 1000))

describe('OpenCode 2.x events', () => {
  it('shows a reply once, and counts its tokens', () => {
    const mapper = new OpencodeEventMapper('t')
    const out = mapAll(text, mapper)
    expect(out).toEqual([
      expect.objectContaining({ type: 'content', text: 'hello', append: true, streamKind: 'assistant' }),
      { type: 'context_window', threadId: 't', usedTokens: 105, maxTokens: 1000 },
    ])
    expect(mapper.takeUsage()).toMatchObject({ inputTokens: 100, outputTokens: 5, costUsd: 0, model: 'mock/m' })
    expect(mapper.takeUsage()).toBeNull()
  })

  it('sends the whole text when a delta was missed', () => {
    const missed = events(text).filter((event) => event.type !== 'session.text.delta')
    const content = mapAll(missed).find((event) => event.type === 'content')
    expect(content).toMatchObject({ text: 'hello' })
    expect(content).not.toHaveProperty('append')
  })

  it('pairs a tool call with its result', () => {
    const out = mapAll(shell)
    const started = out.find((event) => event.type === 'tool.started')
    const completed = out.find((event) => event.type === 'tool.completed')
    expect(started).toMatchObject({ toolName: 'shell', input: { command: expect.any(String) } })
    expect(completed).toMatchObject({ toolId: started?.type === 'tool.started' ? started.toolId : '' })
    expect(completed).not.toHaveProperty('isError')
  })

  it('reads a usage limit, with its reset when there is one', () => {
    const failed = events(free429).find((event) => event.type === 'session.execution.failed')
    const error = failed?.data.error as { type: string; message: string; retryAfterMs?: number }
    expect(limitOfError(error, 1000)).toMatchObject({ limitClass: 'usage_limit' })
    expect(limitOfError({ ...error, retryAfterMs: 5000 }, 1000)?.resetAt).toBe(6000)
    expect(limitOfError({ type: 'provider.rate-limit', message: '', retryAfterMs: 5000 }, 0)).toBeNull()
    expect(limitOfError({ type: 'provider.rate-limit', message: '', retryAfterMs: 60_000 }, 0)?.resetAt).toBe(60_000)
    expect(limitOfError({ type: 'provider.auth', message: '' }, 0)).toBeNull()
  })
})
