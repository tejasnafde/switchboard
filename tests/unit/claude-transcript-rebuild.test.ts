/**
 * Claude Code deletes a session JSONL after `cleanupPeriodDays`, and
 * Switchboard's own history is then the only copy. These are the rules the
 * rebuilt transcript has to keep: it parses back to the same conversation,
 * every tool call is paired, it anchors a fork, and it never overwrites a
 * transcript that exists.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import type { ChatMessage } from '../../src/shared/types'
import { buildClaudeTranscript, writeClaudeTranscript } from '../../src/main/provider/claude-transcript-rebuild'
import { claudeSessionResumePath } from '../../src/main/provider/claude-session-migrate'
import { JsonlParser } from '../../src/main/agent/jsonl-parser'
import { mergeConversationMessages } from '../../src/main/agent/dedupe-messages'
import { assembleClaudeForkAtEvent } from '../../src/main/agent/jsonl-truncate'

const SESSION = '11111111-2222-4333-8444-555555555555'
const CWD = '/tmp/rebuilt-project'
const T0 = Date.parse('2026-10-01T10:00:00.000Z')

const history: ChatMessage[] = [
  { id: 'aaaaaaaa-2222-4333-8444-555555555555', role: 'user', content: 'List the files.', timestamp: T0 },
  {
    id: 'bbbbbbbb-2222-4333-8444-555555555555',
    role: 'assistant',
    content: 'Looking now.',
    timestamp: T0 + 1_000,
    toolCalls: [{ id: 'toolu_1', name: 'Bash', input: '{\n  "command": "ls"\n}', output: 'notes.txt' }],
  },
  { id: 'row-2', role: 'assistant', content: 'One file: notes.txt.', timestamp: T0 + 2_000 },
  { id: 'row-3', role: 'system', content: 'Context handoff: Codex → Claude', timestamp: T0 + 3_000 },
  { id: 'row-4', role: 'user', content: 'Thanks.', timestamp: T0 + 4_000 },
]

function lines(content: string): Array<Record<string, any>> {
  return content
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

describe('buildClaudeTranscript', () => {
  it('replays the conversation as Claude Code JSONL', () => {
    const parsed = lines(buildClaudeTranscript(history, { sessionId: SESSION, cwd: CWD }))
    expect(parsed.map((line) => line.type)).toEqual(['user', 'assistant', 'user', 'assistant', 'user'])
    expect(parsed.every((line) => line.sessionId === SESSION && line.cwd === CWD)).toBe(true)
    // A system row is a Switchboard marker, not a turn the agent ever saw.
    expect(parsed.at(-1).message.content).toBe('Thanks.')
  })

  it('links every line to the one before it', () => {
    const parsed = lines(buildClaudeTranscript(history, { sessionId: SESSION, cwd: CWD }))
    expect(parsed[0].parentUuid).toBeNull()
    for (let i = 1; i < parsed.length; i++) expect(parsed[i].parentUuid).toBe(parsed[i - 1].uuid)
  })

  it('follows each tool call with its own result', () => {
    const parsed = lines(buildClaudeTranscript(history, { sessionId: SESSION, cwd: CWD }))
    const call = parsed[1].message.content.find((block: Record<string, unknown>) => block.type === 'tool_use')
    expect(call).toMatchObject({ id: 'toolu_1', name: 'Bash', input: { command: 'ls' } })
    expect(parsed[2].message.content).toEqual([{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'notes.txt' }])
  })

  it('records a call whose result was never stored, so the pair still closes', () => {
    const open: ChatMessage[] = [
      { id: 'row-ask', role: 'user', content: 'read it', timestamp: T0 },
      {
        id: 'row-open',
        role: 'assistant',
        content: '',
        timestamp: T0 + 1_000,
        toolCalls: [{ id: 'toolu_open', name: 'Read', input: 'not json' }],
      },
    ]
    const parsed = lines(buildClaudeTranscript(open, { sessionId: SESSION, cwd: CWD }))
    expect(parsed[1].message.content).toEqual([
      { type: 'tool_use', id: 'toolu_open', name: 'Read', input: { input: 'not json' } },
    ])
    expect(parsed[2].message.content[0].content).toBe('(result not recorded)')
  })

  it('parses back to the same conversation', () => {
    const replayed: ChatMessage[] = []
    const parser = new JsonlParser((message) => replayed.push(message), 'claude-code')
    parser.feed(buildClaudeTranscript(history, { sessionId: SESSION, cwd: CWD }))
    parser.flush()
    expect(replayed.map((m) => [m.role, m.content])).toEqual([
      ['user', 'List the files.'],
      ['assistant', 'Looking now.'],
      ['assistant', 'One file: notes.txt.'],
      ['user', 'Thanks.'],
    ])
    expect(replayed[1].toolCalls).toMatchObject([{ id: 'toolu_1', name: 'Bash' }])
  })

  it('shows each turn once when the rebuilt file is read back beside its rows', () => {
    // The whole reason each line carries the row's own text. A decorated line
    // pairs with the row neither by id nor by text, and the turn shows twice.
    const parsed: ChatMessage[] = []
    const parser = new JsonlParser((message) => parsed.push(message), 'claude-code')
    parser.feed(buildClaudeTranscript(history, { sessionId: SESSION, cwd: CWD }))
    parser.flush()
    const merged = mergeConversationMessages(parsed, history)
    expect(merged.map((m) => [m.role, m.content])).toEqual([
      ['user', 'List the files.'],
      ['assistant', 'Looking now.'],
      ['assistant', 'One file: notes.txt.'],
      ['system', 'Context handoff: Codex → Claude'],
      ['user', 'Thanks.'],
    ])
  })

  it('never opens on an agent line, which no API request may do', () => {
    // A stored user row with no text of its own (an image on its own) is
    // skipped, so the reply that answered it must be skipped too.
    const imageFirst: ChatMessage[] = [
      { id: 'row-img', role: 'user', content: '', timestamp: T0, images: [{ url: 'data:image/png;base64,AA' }] },
      { id: 'row-reply', role: 'assistant', content: 'A screenshot.', timestamp: T0 + 1_000 },
      { id: 'row-ask', role: 'user', content: 'And now?', timestamp: T0 + 2_000 },
      { id: 'row-answer', role: 'assistant', content: 'Now this.', timestamp: T0 + 3_000 },
    ]
    const parsed = lines(buildClaudeTranscript(imageFirst, { sessionId: SESSION, cwd: CWD }))
    expect(parsed.map((line) => line.type)).toEqual(['user', 'assistant'])
    expect(parsed[0].message.content).toBe('And now?')
  })

  it('states a tool result that was stored empty, which no content block may be', () => {
    const empty: ChatMessage[] = [
      { id: 'row-u', role: 'user', content: 'touch a file', timestamp: T0 },
      {
        id: 'row-a',
        role: 'assistant',
        content: 'Done.',
        timestamp: T0 + 1_000,
        toolCalls: [{ id: 'toolu_empty', name: 'Bash', input: '{}', output: '' }],
      },
    ]
    const parsed = lines(buildClaudeTranscript(empty, { sessionId: SESSION, cwd: CWD }))
    expect(parsed[2].message.content[0].content).toBe('(result not recorded)')
  })

  it('keeps a row id that is a Claude event id, so a fork still anchors on it', () => {
    const content = buildClaudeTranscript(history, { sessionId: SESSION, cwd: CWD })
    const anchored = assembleClaudeForkAtEvent([content], 'bbbbbbbb-2222-4333-8444-555555555555')
    expect(anchored.anchorFound).toBe(true)
    expect(anchored.keptVisibleCount).toBe(2)
  })

  it("leaves out a subagent's own steps, which the parent never ran", () => {
    const withSubagent: ChatMessage[] = [
      { id: 'row-u', role: 'user', content: 'research it', timestamp: T0 },
      {
        id: 'row-a',
        role: 'assistant',
        content: 'Delegating.',
        timestamp: T0 + 1_000,
        toolCalls: [
          { id: 'toolu_agent', name: 'Agent', input: '{}', output: 'found it' },
          { id: 'toolu_sub', name: 'Grep', input: '{}', output: 'x', parentToolCallId: 'toolu_agent' },
        ],
      },
      {
        id: 'row-sub',
        role: 'assistant',
        content: 'subagent text',
        parentToolCallId: 'toolu_agent',
        timestamp: T0 + 2_000,
      },
    ]
    const parsed = lines(buildClaudeTranscript(withSubagent, { sessionId: SESSION, cwd: CWD }))
    expect(parsed).toHaveLength(3)
    expect(parsed[1].message.content.map((block: { id?: string }) => block.id).filter(Boolean)).toEqual(['toolu_agent'])
    expect(parsed[2].message.content.map((block: { tool_use_id: string }) => block.tool_use_id)).toEqual([
      'toolu_agent',
    ])
  })

  it("gives another agent's tool calls ids the Claude API takes, each one once", () => {
    const call = { id: 'step-9f2c:0', name: 'run_command', input: '{}', output: 'ok' }
    const mixed: ChatMessage[] = [
      history[0],
      { id: 'row-a', role: 'assistant', content: 'First.', timestamp: T0 + 1_000, toolCalls: [call] },
      { id: 'row-b', role: 'assistant', content: 'Second.', timestamp: T0 + 2_000, toolCalls: [call] },
    ]
    const content = buildClaudeTranscript(mixed, { sessionId: SESSION, cwd: CWD })
    const blocks = lines(content).flatMap((line) => (Array.isArray(line.message.content) ? line.message.content : []))
    const uses = blocks.filter((b) => b.type === 'tool_use').map((b) => b.id)
    expect(uses).toEqual(['step-9f2c_0', 'step-9f2c_0_2'])
    expect(blocks.filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id)).toEqual(uses)

    const parsed: ChatMessage[] = []
    const parser = new JsonlParser((message) => parsed.push(message), 'claude-code')
    parser.feed(content)
    parser.flush()
    const merged = mergeConversationMessages(parsed, mixed)
    expect(merged.filter((m) => m.content === 'First.')).toHaveLength(1)
    expect(merged.find((m) => m.content === 'First.')?.toolCalls).toHaveLength(1)
  })

  it('keeps only the newest turns that fit, and tells the model so', () => {
    const long: ChatMessage[] = Array.from({ length: 20 }, (_, i) => [
      { id: `u${i}`, role: 'user' as const, content: `Question ${i}`, timestamp: T0 + i * 2_000 },
      {
        id: `a${i}`,
        role: 'assistant' as const,
        content: `Answer ${i}`,
        timestamp: T0 + i * 2_000 + 1_000,
        toolCalls: [{ id: `t${i}`, name: 'Bash', input: '{}', output: 'x'.repeat(50_000) }],
      },
    ]).flat()
    const content = buildClaudeTranscript(long, { sessionId: SESSION, cwd: CWD })
    const parsed = lines(content)
    expect(content.length).toBeLessThan(450_000)
    expect(parsed[0]).toMatchObject({ type: 'user', isMeta: true, parentUuid: null })
    expect(parsed[1]).toMatchObject({ message: { content: 'Question 13' }, parentUuid: parsed[0].uuid })
    expect(content).toContain('Answer 19')
  })

  it('keeps the last turn also when it is too large on its own', () => {
    const huge: ChatMessage[] = [
      ...history,
      { id: 'u9', role: 'user', content: 'Read it all.', timestamp: T0 + 9_000 },
      { id: 'a9', role: 'assistant', content: 'y'.repeat(500_000), timestamp: T0 + 9_500 },
    ]
    const parsed = lines(buildClaudeTranscript(huge, { sessionId: SESSION, cwd: CWD }))
    expect(parsed.map((line) => line.type)).toEqual(['user', 'user', 'assistant'])
    expect(parsed[1].message.content).toBe('Read it all.')
  })

  it('writes nothing for a history with no replayable turn', () => {
    expect(buildClaudeTranscript([history[3]], { sessionId: SESSION, cwd: CWD })).toBe('')
  })
})

describe('writeClaudeTranscript', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sb-rebuild-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('writes at the path --resume reads', () => {
    expect(writeClaudeTranscript({ messages: history, sessionId: SESSION, cwd: CWD, dir })).toBe(true)
    const path = claudeSessionResumePath(dir, SESSION, CWD)
    expect(lines(readFileSync(path, 'utf8'))).toHaveLength(5)
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it('never overwrites a transcript that exists', () => {
    const path = claudeSessionResumePath(dir, SESSION, CWD)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, 'the real transcript\n')
    expect(writeClaudeTranscript({ messages: history, sessionId: SESSION, cwd: CWD, dir })).toBe(false)
    expect(readFileSync(path, 'utf8')).toBe('the real transcript\n')
  })

  it('reports a history it cannot replay instead of writing an empty file', () => {
    expect(writeClaudeTranscript({ messages: [history[3]], sessionId: SESSION, cwd: CWD, dir })).toBe(false)
    expect(() => readFileSync(claudeSessionResumePath(dir, SESSION, CWD), 'utf8')).toThrow()
  })
})
