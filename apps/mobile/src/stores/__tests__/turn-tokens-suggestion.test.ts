/**
 * The chat store keeps the last turn's token counts and the agent's suggested
 * next prompt, which a new turn or the user's own typing clears.
 */
import { prunePersistedThreads, threadKey, useChatStore } from '../chat'

const KEY = threadKey('mac', 't1')
const thread = () => useChatStore.getState().threads[KEY]
const ingest = (event: Parameters<ReturnType<typeof useChatStore.getState>['ingestNow']>[1]) =>
  useChatStore.getState().ingestNow('mac', event)

beforeEach(() => {
  useChatStore.setState({ threads: {} })
})

describe('turn tokens', () => {
  it('keeps the counts the turn reported', () => {
    ingest({ type: 'turn.completed', threadId: 't1', costUsd: 0.5, inputTokens: 12_000, outputTokens: 800 })
    expect(thread()).toMatchObject({ costUsd: 0.5, lastTurnInputTokens: 12_000, lastTurnOutputTokens: 800 })
  })

  it('drops them for a turn from an older backend that omits them', () => {
    ingest({ type: 'turn.completed', threadId: 't1', inputTokens: 12_000, outputTokens: 800 })
    ingest({ type: 'turn.completed', threadId: 't1', costUsd: 0.7 })
    expect(thread().costUsd).toBe(0.7)
    expect(thread().lastTurnInputTokens).toBeUndefined()
    expect(thread().lastTurnOutputTokens).toBeUndefined()
  })
})

describe('prompt suggestion', () => {
  const suggest = (text: string) => ingest({ type: 'prompt.suggestion', threadId: 't1', text })

  it('keeps the trimmed text', () => {
    suggest('  run the tests \n')
    expect(thread().promptSuggestion).toBe('run the tests')
  })

  it('ignores an empty suggestion', () => {
    suggest('run the tests')
    suggest('   ')
    expect(thread().promptSuggestion).toBe('run the tests')
  })

  it('goes when a turn starts', () => {
    suggest('run the tests')
    ingest({ type: 'status', threadId: 't1', status: 'running' })
    expect(thread().promptSuggestion).toBeUndefined()
  })

  it('ignores a suggestion that arrives once the next turn runs', () => {
    ingest({ type: 'status', threadId: 't1', status: 'running' })
    suggest('run the tests')
    expect(thread().promptSuggestion).toBeUndefined()
  })

  it('stays when the status is anything but running', () => {
    suggest('run the tests')
    ingest({ type: 'status', threadId: 't1', status: 'idle' })
    expect(thread().promptSuggestion).toBe('run the tests')
  })

  it('goes when another client sends a message', () => {
    suggest('run the tests')
    ingest({ type: 'user.message', threadId: 't1', text: 'something else', at: 1, origin: 'desktop-1' })
    expect(thread().promptSuggestion).toBeUndefined()
  })

  it('goes when a message is queued', () => {
    suggest('run the tests')
    ingest({ type: 'turn.queued', threadId: 't1', messageId: 'm1', text: 'later' })
    expect(thread().promptSuggestion).toBeUndefined()
  })

  it('goes when this phone sends or the user dismisses it', () => {
    suggest('run the tests')
    useChatStore.getState().addUserMessage(KEY, 'hi')
    expect(thread().promptSuggestion).toBeUndefined()
    suggest('run the tests')
    useChatStore.getState().dismissPromptSuggestion(KEY)
    expect(thread().promptSuggestion).toBeUndefined()
  })

  it('is never cached', () => {
    suggest('run the tests')
    expect(prunePersistedThreads(useChatStore.getState().threads)[KEY].promptSuggestion).toBeUndefined()
  })
})
