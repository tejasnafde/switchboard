import { describe, it, expect, vi } from 'vitest'
import { ClaudeAdapter } from '../../src/main/provider/adapters/claude-adapter'
import { ClaudeTaskBook } from '../../src/main/provider/adapters/claude-task-book'

describe('Claude compaction moves the context meter', () => {
  it('reports the size after compaction at once, with the last known limit', () => {
    const adapter = new ClaudeAdapter()
    const onEvent = vi.fn()
    const active = {
      onEvent,
      query: null,
      contextMax: 400_000,
      session: { threadId: 't' },
      watchdog: { activity: vi.fn() },
      stderrTail: { clear: vi.fn() },
      taskBook: new ClaudeTaskBook(),
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(adapter as any).handleSDKMessage('t', active, {
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'b1',
      compact_metadata: { trigger: 'auto', pre_tokens: 367_000, post_tokens: 20_200 },
    })
    expect(onEvent).toHaveBeenCalledWith({
      type: 'context_window',
      threadId: 't',
      usedTokens: 20_200,
      maxTokens: 400_000,
    })
  })
})
