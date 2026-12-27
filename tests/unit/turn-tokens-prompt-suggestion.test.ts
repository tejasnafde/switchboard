import { describe, expect, it, vi } from 'vitest'
import { NO_TOKENS, turnTokenCounts } from '@shared/spend'
import { turnTokensLabel } from '@shared/format'
import { cleanPromptSuggestion, promptSuggestionsChoice } from '@shared/prompt-suggestion'
import { ClaudeAdapter } from '../../src/main/provider/adapters/claude-adapter'
import { TurnWatchdog, StderrTail } from '../../src/main/provider/turn-watchdog'
import { LogLines } from '../../src/main/secrets/log-redaction'

describe('turnTokenCounts', () => {
  it('counts cached input as input', () => {
    expect(
      turnTokenCounts({ inputTokens: 10, outputTokens: 40, cacheReadTokens: 1_000, cacheWriteTokens: 200 }),
    ).toEqual({ inputTokens: 1_210, outputTokens: 40 })
  })

  it('says nothing when the agent reported no tokens', () => {
    expect(turnTokenCounts(NO_TOKENS)).toEqual({})
    expect(turnTokenCounts(undefined)).toEqual({})
  })
})

describe('turnTokensLabel', () => {
  it('formats both counts compactly', () => {
    expect(turnTokensLabel(12_345, 1_234)).toBe('12.3k in · 1.2k out')
    expect(turnTokensLabel(900, 40)).toBe('900 in · 40 out')
  })

  it('is null when either count is missing (an older backend)', () => {
    expect(turnTokensLabel(undefined, 40)).toBeNull()
    expect(turnTokensLabel(12, undefined)).toBeNull()
  })
})

describe('prompt suggestions', () => {
  it('is on unless stored off', () => {
    // Off by default: each suggestion is an extra background request.
    expect(promptSuggestionsChoice(null)).toBe(false)
    expect(promptSuggestionsChoice(undefined)).toBe(false)
    expect(promptSuggestionsChoice('true')).toBe(true)
    expect(promptSuggestionsChoice('false')).toBe(false)
  })

  it('trims, and drops empty, oversized and non-string text', () => {
    expect(cleanPromptSuggestion('  run the tests \n')).toBe('run the tests')
    expect(cleanPromptSuggestion('   ')).toBeNull()
    expect(cleanPromptSuggestion('x'.repeat(501))).toBeNull()
    expect(cleanPromptSuggestion(42)).toBeNull()
  })
})

describe('ClaudeAdapter turn tokens and suggestions', () => {
  function setup() {
    const adapter = new ClaudeAdapter()
    const active = {
      session: {
        threadId: 't1',
        provider: 'claude' as const,
        status: 'running',
        runtimeMode: 'sandbox',
        cwd: '/tmp',
        createdAt: 0,
      },
      query: null,
      prompt: { push: vi.fn(), close: vi.fn(), remove: vi.fn(() => false), forget: vi.fn(), answered: vi.fn() },
      onEvent: vi.fn(),
      abortController: new AbortController(),
      pendingApprovals: new Map(),
      pendingQuestions: new Map(),
      currentMessageId: null,
      currentReasoningMessageId: null,
      partialMessageText: new Map(),
      lastKnownModel: null,
      draining: true,
      turnStartedAt: Date.now(),
      queuedTurns: [],
      skills: [],
      instanceEnv: {},
      instanceOauthDir: null,
      watchdog: new TurnWatchdog(180_000, () => {}),
      stderrTail: new StderrTail(2_000),
      stderrLog: new LogLines(() => {}),
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(adapter as any).sessions.set('t1', active)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const feed = (msg: unknown) => (adapter as any).handleSDKMessage('t1', active, msg)
    const events = () => active.onEvent.mock.calls.map(([e]) => e)
    return { active, feed, events }
  }

  it('puts the turn input (cache included) and output on turn.completed', () => {
    const { active, feed, events } = setup()
    feed({
      type: 'result',
      subtype: 'success',
      total_cost_usd: 0.5,
      usage: { input_tokens: 5, output_tokens: 300, cache_read_input_tokens: 12_000, cache_creation_input_tokens: 95 },
    })
    expect(events().find((e) => e.type === 'turn.completed')).toMatchObject({ inputTokens: 12_100, outputTokens: 300 })
    active.watchdog.turnEnded()
  })

  it('reports the context of the last main-thread call as usedTokens, not the uncached input or the turn total', () => {
    const { active, feed, events } = setup()
    const call = (cached: number, parent: string | null = null) =>
      feed({
        type: 'assistant',
        parent_tool_use_id: parent,
        message: { content: [], usage: { input_tokens: 6, cache_read_input_tokens: cached, output_tokens: 1 } },
      })
    call(310_000)
    call(316_994)
    call(20_000, 'toolu_subagent')
    feed({ type: 'result', subtype: 'success', usage: { input_tokens: 12, cache_read_input_tokens: 626_994 } })
    expect(events().find((e) => e.type === 'turn.completed').usedTokens).toBe(317_000)
    active.watchdog.turnEnded()
  })

  it('turns a prompt_suggestion message into a prompt.suggestion event', () => {
    const { active, feed, events } = setup()
    feed({ type: 'prompt_suggestion', suggestion: ' commit it ', uuid: 'u', session_id: 's' })
    feed({ type: 'prompt_suggestion', suggestion: '', uuid: 'u2', session_id: 's' })
    expect(events().filter((e) => e.type === 'prompt.suggestion')).toEqual([
      { type: 'prompt.suggestion', threadId: 't1', text: 'commit it' },
    ])
    active.watchdog.turnEnded()
  })
})
