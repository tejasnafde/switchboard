import { describe, expect, it } from 'vitest'
import type { ChatMessage, ToolCall } from '@shared/types'
import { stepDurationLabel, toolCallStatus, workSummary } from '@shared/work-log'
import { isReasoningMessage, isReasoningNoticeId, thoughtLabel, withoutReasoning } from '@shared/reasoning'

const call = (name: string, input: unknown, extra: Partial<ToolCall> = {}): ToolCall => ({
  id: `${name}-${Math.random()}`,
  name,
  input: JSON.stringify(input),
  ...extra,
})

describe('workSummary', () => {
  it('names each kind of work with a verb and a count, in the order it happened', () => {
    const summary = workSummary([
      call('Read', { file_path: 'src/auth/callback.ts' }, { output: 'x' }),
      call('Read', { file_path: 'src/auth/state-store.ts' }, { output: 'x' }),
      call('Edit', { file_path: 'src/auth/callback.ts' }, { output: 'ok' }),
      call('Bash', { command: 'npm test' }, { output: 'fail', isError: true }),
      call('Edit', { file_path: 'tests/auth/callback.test.ts' }, { output: 'ok' }),
      call('Bash', { command: 'npm test' }, { output: 'ok' }),
      call('mcp__switchboard__start_children', { tasks: [{ title: 'Audit' }] }, { output: 'ok' }),
    ])
    expect(summary.text).toBe('Read 2 files, edited 2, ran 2 commands, started 1 child chat')
    // npm test failed, then passed on the retry: not a failure of the group.
    expect(summary.failed).toBe(0)
    expect(summary.retried).toBe('Passed on retry')
  })

  it('names loaded tools, agent checks and read chats', () => {
    const summary = workSummary([
      call('ToolSearch', { query: 'select:CronCreate,CronList' }, { output: 'ok' }),
      call('mcp__switchboard__list_agents', {}, { output: 'ok' }),
      call('mcp__switchboard__list_agents', {}, { output: 'ok' }),
      call('mcp__switchboard__read_child', { childId: 'a' }, { output: 'ok' }),
      call('mcp__switchboard__read_child', { childId: 'a', offset: 9 }, { output: 'ok' }),
    ])
    expect(summary.text).toBe('Loaded 2 tools, checked agents, read 1 chat')
  })

  it('counts distinct files and patterns', () => {
    const summary = workSummary([
      call('Grep', { pattern: 'retryDelay' }, { output: '' }),
      call('Read', { file_path: 'a.ts' }, { output: 'x' }),
      call('Read', { file_path: 'a.ts', offset: 30 }, { output: 'x' }),
      call('Bash', { command: 'node x.mjs' }, { output: 'ok' }),
    ])
    expect(summary.text).toBe('Searched 1 pattern, read 1 file, ran 1 command')
  })

  it('reads Codex and ACP spellings', () => {
    const summary = workSummary([
      call('shell', { command: ['bash', '-lc', 'ls'] }, { output: '' }),
      call('apply_patch', '*** Begin Patch\n*** Update File: a.ts\n*** Add File: b.ts\n*** End Patch'),
      call('execute', { command: 'npm test' }, { output: 'ok' }),
    ])
    expect(summary.text).toBe('Ran 2 commands, edited 2 files')
  })

  it('falls back to tools for anything it cannot name', () => {
    expect(workSummary([call('mcp__linear__list_issues', {}), call('Frobnicate', {})]).text).toBe('Used 2 tools')
    expect(workSummary([]).text).toBe('')
  })
})

describe('toolCallStatus', () => {
  it('reads a finished call with empty output as completed, never running', () => {
    expect(toolCallStatus(call('Bash', {}, { output: '' }), true)).toBe('completed')
    expect(toolCallStatus(call('Bash', {}, { status: 'completed' }), true)).toBe('completed')
  })
  it('reads a call with no result as running only while its turn is live', () => {
    expect(toolCallStatus(call('Bash', {}), true)).toBe('running')
    expect(toolCallStatus(call('Bash', {}), false)).toBe('completed')
  })
  it('reads an error flag as error', () => {
    expect(toolCallStatus(call('Bash', {}, { output: 'boom', isError: true }), false)).toBe('error')
  })
})

describe('reasoning helpers', () => {
  const thinking: ChatMessage = { id: 'think_1', role: 'assistant', content: 'hmm', timestamp: 1, reasoning: {} }
  const reply: ChatMessage = { id: 'a', role: 'assistant', content: 'Done.', timestamp: 2 }

  it('tells thinking from replies and drops it on request', () => {
    expect(isReasoningMessage(thinking)).toBe(true)
    expect(isReasoningMessage(reply)).toBe(false)
    expect(withoutReasoning([thinking, reply])).toEqual([reply])
  })

  it('keeps Switchboard notices sent on the reasoning stream out of thinking', () => {
    expect(isReasoningNoticeId('sys_retry_1')).toBe(true)
    expect(isReasoningNoticeId('sys_compacting_1')).toBe(true)
    expect(isReasoningNoticeId('think_abc_1')).toBe(false)
  })

  it('labels thinking by how long it took', () => {
    expect(thoughtLabel(6_200)).toBe('Thought for 6s')
    expect(thoughtLabel(400)).toBe('Thought for 1s')
    expect(thoughtLabel(75_000)).toBe('Thought for 1m 15s')
    expect(thoughtLabel(undefined)).toBe('Thought')
  })

  it('labels a step duration compactly', () => {
    expect(stepDurationLabel(120)).toBe('0.1s')
    expect(stepDurationLabel(6_240)).toBe('6.2s')
    expect(stepDurationLabel(41_000)).toBe('41s')
    expect(stepDurationLabel(undefined)).toBe('')
  })
})

describe('workSummary retries', () => {
  it('folds a failure the same step then passed into "N passed on retry"', () => {
    const summary = workSummary([
      call('Bash', { command: 'npx vitest run' }, { output: 'Tests  1 failed | 13 passed (14)', isError: true }),
      call('Edit', { file_path: 'a.ts' }, { output: 'ok' }),
      call('Bash', { command: 'npx vitest run' }, { output: ' Test Files  3 passed (3)\n      Tests  14 passed (14)' }),
    ])
    expect(summary.failed).toBe(0)
    expect(summary.retried).toBe('14 passed on retry')
  })

  it('still counts a failure no later run of the same step fixed', () => {
    const summary = workSummary([
      call('Bash', { command: 'npm test' }, { output: 'boom', isError: true }),
      call('Bash', { command: 'npm run lint' }, { output: 'ok' }),
    ])
    expect(summary.failed).toBe(1)
    expect(summary.retried).toBeUndefined()
  })

  it('counts the last failure when a retry passed and a later run failed again', () => {
    const summary = workSummary([
      call('Bash', { command: 'npm test' }, { output: 'boom', isError: true }),
      call('Bash', { command: 'npm test' }, { output: '3 passed' }),
      call('Bash', { command: 'npm test' }, { output: 'boom', isError: true }),
    ])
    expect(summary.failed).toBe(1)
  })

  it('does not take a retry still running as a pass', () => {
    const summary = workSummary([
      call('Bash', { command: 'npm test' }, { output: 'boom', isError: true }),
      call('Bash', { command: 'npm test' }),
    ])
    expect(summary.failed).toBe(1)
    expect(summary.retried).toBeUndefined()
  })

  it('names how many steps passed on retry when there are several', () => {
    const summary = workSummary([
      call('Bash', { command: 'npm test' }, { output: 'boom', isError: true }),
      call('Bash', { command: 'npm run lint' }, { output: 'boom', isError: true }),
      call('Bash', { command: 'npm test' }, { output: 'ok' }),
      call('Bash', { command: 'npm run lint' }, { output: 'ok' }),
    ])
    expect(summary.failed).toBe(0)
    expect(summary.retried).toBe('2 steps passed on retry')
  })
})
