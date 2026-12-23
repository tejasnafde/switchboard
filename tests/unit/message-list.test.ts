import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'
import type { ChatMessage } from '../../src/shared/types'
import {
  followUpTarget,
  groupIntoTurns,
  onlyContentChanged,
  roleLabel,
} from '../../src/renderer/components/chat/MessageList'
import {
  changedFilesLabel,
  findCollapsedFilesGroupKey,
  isFilesGroupExpanded,
  projectTurnPresentation,
  workGroupView,
} from '../../src/renderer/components/chat/turn-presentation'

const messageListSource = readFileSync(
  new URL('../../src/renderer/components/chat/MessageList.tsx', import.meta.url),
  'utf8',
)

/**
 * Regression tests for MessageList.groupIntoTurns.
 *
 * Real bug shipped to main on 2026-04-20: the empty-content filter inside
 * groupIntoTurns dropped any message with `content === ''` that didn't also
 * have toolCalls or an approval attachment. QuestionCard and PlanCard
 * messages have empty content (the UI is in the attachment), so they were
 * silently filtered out before rendering - the message was in the store,
 * just invisible.
 *
 * Attachments that MUST keep a message alive:
 *   - toolCalls   (ToolCallBlock)
 *   - approval    (ApprovalCard)
 *   - question    (QuestionCard)  ← regressed
 *   - plan        (PlanCard)      ← regressed
 *   - images      (user image-only message) ← regressed
 */

function msg(partial: Partial<ChatMessage>): ChatMessage {
  return {
    id: partial.id ?? `m_${Math.random().toString(36).slice(2, 8)}`,
    role: partial.role ?? 'assistant',
    content: partial.content ?? '',
    timestamp: partial.timestamp ?? Date.now(),
    ...partial,
  }
}

const NOTICE =
  '<task-notification>\n<status>completed</status>\n<summary>Build finished</summary>\n</task-notification>'
const AUTO_START =
  '[[sb:approval-result]] {"requestId":"hb_1_ab","title":"Start child chats","outcome":"done","text":"Starting 1 child chat.","delivery":"none"}'

describe('Switchboard rows in the timeline', () => {
  it("leaves out an older build's auto-start row, which repeated the tool row", () => {
    const groups = groupIntoTurns([
      msg({
        id: 'tool',
        role: 'assistant',
        toolCalls: [{ id: 't', name: 'mcp__switchboard__start_children', input: '{}' }],
      }),
      msg({ id: 'row', role: 'system', content: AUTO_START }),
      msg({ id: 'after', role: 'assistant', content: 'Started.' }),
    ])
    expect(groups.map((g) => g.map((m) => m.id))).toEqual([['tool', 'after']])
  })

  it('keeps a background notice inside the running agent turn and its work group', () => {
    const tool = (id: string) =>
      msg({ id, role: 'assistant', toolCalls: [{ id: `t${id}`, name: 'Bash', input: '{}' }] })
    const groups = groupIntoTurns([
      msg({ id: 'u', role: 'user', content: 'go' }),
      tool('a'),
      msg({ id: 'n', role: 'user', content: NOTICE }),
      tool('b'),
      msg({ id: 'r', role: 'assistant', content: 'Done.' }),
    ])
    expect(groups.map((g) => g.map((m) => m.id))).toEqual([['u'], ['a', 'n', 'b', 'r']])
    const items = projectTurnPresentation(groups[1])
    expect(items.map((i) => i.kind)).toEqual(['activity', 'message'])
    expect(items[0]).toMatchObject({ toolCount: 2 })
  })

  it('still starts a turn of its own for a notice after the user spoke', () => {
    const groups = groupIntoTurns([
      msg({ id: 'u', role: 'user', content: 'go' }),
      msg({ id: 'n', role: 'user', content: NOTICE }),
    ])
    expect(groups.map((g) => g.map((m) => m.id))).toEqual([['u', 'n']])
  })
})

describe('groupIntoTurns', () => {
  it('drops a message that holds only agent_digest tags (Codex commentary)', () => {
    const groups = groupIntoTurns([
      msg({ id: 'u', role: 'user', content: 'hi' }),
      msg({ id: 'digest', role: 'assistant', content: '<agent_digest>Reading files</agent_digest>\n' }),
      msg({ id: 'tool', role: 'assistant', toolCalls: [{ id: 't', name: 'Bash', input: 'ls' }] }),
      msg({ id: 'answer', role: 'assistant', content: 'Done.\n<agent_digest>Done</agent_digest>' }),
    ])
    expect(groups.map((g) => g.map((m) => m.id))).toEqual([['u'], ['tool', 'answer']])
  })

  it('drops truly-empty messages (no content, no attachments)', () => {
    const messages: ChatMessage[] = [
      msg({ role: 'user', content: 'hi' }),
      msg({ role: 'assistant', content: '' }), // truly empty
      msg({ role: 'user', content: 'hello?' }),
    ]
    const groups = groupIntoTurns(messages)
    // Empty assistant message skipped → the two user messages group into
    // a single turn because they're now consecutive.
    expect(groups).toHaveLength(1)
    expect(groups[0]).toHaveLength(2)
    expect(groups[0][0].content).toBe('hi')
    expect(groups[0][1].content).toBe('hello?')
  })

  it('keeps assistant messages with toolCalls even if content is empty', () => {
    const messages: ChatMessage[] = [
      msg({ role: 'user', content: 'run ls' }),
      msg({
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 't1', name: 'Bash', input: 'ls' }],
      }),
    ]
    const groups = groupIntoTurns(messages)
    expect(groups).toHaveLength(2)
    expect(groups[1][0].toolCalls).toBeDefined()
  })

  it('keeps assistant messages with approval (ApprovalCard) even if empty', () => {
    const messages: ChatMessage[] = [
      msg({ role: 'user', content: 'do it' }),
      msg({
        role: 'assistant',
        content: '',
        approval: { toolName: 'Write', detail: '{}', status: 'pending' },
      }),
    ]
    const groups = groupIntoTurns(messages)
    expect(groups).toHaveLength(2)
    expect(groups[1][0].approval?.status).toBe('pending')
  })

  // ── The regressed cases ─────────────────────────────────────────

  it('keeps assistant messages with question attachment (QuestionCard)', () => {
    const messages: ChatMessage[] = [
      msg({ role: 'user', content: 'ask me' }),
      msg({
        role: 'assistant',
        content: '',
        question: {
          requestId: 'q1',
          status: 'pending',
          questions: [
            {
              id: 'q1.0',
              header: 'Choose',
              question: 'Pick one',
              options: [{ label: 'A' }, { label: 'B' }],
              multiSelect: false,
            },
          ],
        },
      }),
    ]
    const groups = groupIntoTurns(messages)
    expect(groups).toHaveLength(2)
    expect(groups[1][0].question?.requestId).toBe('q1')
  })

  it('keeps assistant messages with plan attachment (PlanCard)', () => {
    const messages: ChatMessage[] = [
      msg({ role: 'user', content: 'plan it' }),
      msg({
        role: 'assistant',
        content: '',
        plan: { id: 'plan_1', markdown: '# Plan\n- step 1' },
      }),
    ]
    const groups = groupIntoTurns(messages)
    expect(groups).toHaveLength(2)
    expect(groups[1][0].plan?.id).toBe('plan_1')
  })

  it('keeps assistant messages with a fileDiff attachment (FileDiffCard)', () => {
    const messages: ChatMessage[] = [
      msg({ role: 'user', content: 'edit it' }),
      msg({
        role: 'assistant',
        content: '',
        fileDiff: {
          fileEditId: '1:src/a.ts',
          repoRoot: '/repo',
          relPath: 'src/a.ts',
          changeKind: 'modify',
          oldContent: 'old\n',
          newContent: 'new\n',
          status: 'pending',
        },
      }),
    ]
    const groups = groupIntoTurns(messages)
    expect(groups).toHaveLength(2)
    expect(groups[1][0].fileDiff?.relPath).toBe('src/a.ts')
  })

  it('drops a counted card for a change made outside the chat (nothing to read or do)', () => {
    const messages: ChatMessage[] = [
      msg({ role: 'user', content: 'edit it' }),
      msg({
        role: 'assistant',
        content: '',
        fileDiff: {
          fileEditId: '1:.switchboard/worktrees/x',
          repoRoot: '/repo',
          relPath: '.switchboard/worktrees/x',
          changeKind: 'add',
          oldContent: '',
          newContent: '',
          status: 'pending',
          noRevert: 'outside',
          diffOmitted: { reason: 'setting', addedLines: 517, removedLines: 0, countsExact: true },
        },
      }),
    ]
    expect(groupIntoTurns(messages)).toHaveLength(1)
  })

  it('keeps system messages that only have a denial (plan-mode block pill)', () => {
    const messages: ChatMessage[] = [
      msg({ role: 'user', content: 'write a file' }),
      msg({
        role: 'system',
        content: '',
        denial: {
          toolName: 'Write',
          reason: 'Plan mode - blocked',
          mode: 'plan',
        },
      }),
    ]
    const groups = groupIntoTurns(messages)
    expect(groups).toHaveLength(2)
    expect(groups[1][0].denial?.toolName).toBe('Write')
    expect(groups[1][0].denial?.mode).toBe('plan')
  })

  it('keeps user messages that only have images (no text)', () => {
    const messages: ChatMessage[] = [
      msg({
        role: 'user',
        content: '',
        images: [{ url: 'data:image/png;base64,xyz', mimeType: 'image/png' }],
      }),
      msg({ role: 'assistant', content: 'got your image' }),
    ]
    const groups = groupIntoTurns(messages)
    expect(groups).toHaveLength(2)
    expect(groups[0][0].images).toHaveLength(1)
    expect(groups[1][0].content).toBe('got your image')
  })

  it('keeps assistant messages that only have a todo list', () => {
    const messages = [
      msg({
        id: 'todos',
        todos: { id: 'list', items: [{ text: 'Ship it', status: 'in_progress' }] },
      }),
    ]

    expect(groupIntoTurns(messages)[0]?.[0]).toBe(messages[0])
  })

  it('groups consecutive assistant messages into a single turn', () => {
    const messages: ChatMessage[] = [
      msg({ role: 'user', content: 'hi' }),
      msg({ role: 'assistant', content: 'hello' }),
      msg({ role: 'assistant', content: 'here is more' }),
      msg({
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 't', name: 'Read', input: '' }],
      }),
      msg({ role: 'user', content: 'ok' }),
    ]
    const groups = groupIntoTurns(messages)
    expect(groups).toHaveLength(3)
    expect(groups[0][0].role).toBe('user')
    expect(groups[1]).toHaveLength(3) // three consecutive assistant messages
    expect(groups[2][0].role).toBe('user')
  })

  it('handles an empty input without throwing', () => {
    expect(groupIntoTurns([])).toEqual([])
  })

  it('handles all-empty messages and returns empty groups', () => {
    const messages: ChatMessage[] = [msg({ role: 'assistant', content: '' }), msg({ role: 'assistant', content: '' })]
    expect(groupIntoTurns(messages)).toEqual([])
  })
})

describe('projectTurnPresentation', () => {
  it('does not smooth-scroll dynamically measured transcript rows', () => {
    expect(messageListSource).not.toMatch(/scrollToIndex\([^\n]+behavior:\s*['"]smooth['"]/)
  })

  it('keeps tool activity collapsed and user-controlled while tools run', () => {
    expect(messageListSource).not.toMatch(/<details[^>]*open=\{running\}/)
  })

  it('summarises a work group by what it did, with failures and its measured span', () => {
    const view = workGroupView(
      [
        msg({ id: 'think', content: 'hmm', reasoning: { durationMs: 8_000 }, timestamp: 1_000 }),
        msg({
          toolCalls: [
            { id: 'a', name: 'Read', input: '{"file_path":"a.ts"}', output: 'x', startedAt: 9_000, durationMs: 100 },
          ],
        }),
        msg({
          toolCalls: [
            {
              id: 'b',
              name: 'Bash',
              input: '{"command":"npm test"}',
              output: 'boom',
              isError: true,
              startedAt: 10_000,
              durationMs: 32_000,
            },
          ],
        }),
      ],
      { live: false },
    )
    expect(view).toMatchObject({
      summary: 'Read 1 file, ran 1 command',
      failed: 1,
      durationLabel: '41s',
      thoughtOnly: false,
    })
  })

  it('uses the turn duration for the only work group when nothing was measured', () => {
    const tools = [msg({ toolCalls: [{ id: 'a', name: 'Read', input: '{}', output: 'x' }] })]
    expect(workGroupView(tools, { live: false, turnDurationMs: 18_000 }).durationLabel).toBe('18s')
    expect(workGroupView(tools, { live: false }).durationLabel).toBe('')
  })

  it('reads thinking alone as a thought, and as Thinking while it runs', () => {
    const done = [msg({ content: 'hmm', reasoning: { durationMs: 6_000 } })]
    expect(workGroupView(done, { live: false })).toMatchObject({ summary: 'Thought for 6s', thoughtOnly: true })
    const open = [msg({ content: 'hmm', reasoning: {} })]
    expect(workGroupView(open, { live: true })).toMatchObject({ summary: 'Thinking', thoughtOnly: true, live: true })
    expect(workGroupView(open, { live: false }).summary).toBe('Thought')
  })

  it('folds thinking into the tool group that follows it', () => {
    const think = msg({ id: 'think', content: 'hmm', reasoning: {} })
    const tool = msg({ id: 'tool', toolCalls: [{ id: 'a', name: 'Read', input: 'a.ts' }] })
    const answer = msg({ id: 'answer', content: 'Done.' })
    expect(projectTurnPresentation([think, tool, answer])).toEqual([
      { kind: 'activity', messages: [think, tool], toolCount: 1 },
      { kind: 'message', message: answer },
    ])
  })

  it('keeps a thinking row that has no text yet, so Thinking shows at once', () => {
    const groups = groupIntoTurns([msg({ id: 'think', content: '', reasoning: {} })])
    expect(groups.flat().map((m) => m.id)).toEqual(['think'])
  })

  it('formats the changed-files label used by both the header and the collapsed toggle', () => {
    expect(changedFilesLabel(1)).toBe('Changed 1 file')
    expect(changedFilesLabel(8)).toBe('Changed 8 files')
  })

  it('a changed-files group expands when the global setting is on, regardless of local state', () => {
    expect(isFilesGroupExpanded(true, new Set(), 'turn-1')).toBe(true)
  })

  it('a changed-files group stays collapsed until its own key is expanded locally', () => {
    expect(isFilesGroupExpanded(false, new Set(), 'turn-1')).toBe(false)
    expect(isFilesGroupExpanded(false, new Set(['turn-2']), 'turn-1')).toBe(false)
    expect(isFilesGroupExpanded(false, new Set(['turn-1']), 'turn-1')).toBe(true)
  })

  it('keeps the turn duration of a dropped digest-only message on the agent message before it', () => {
    const groups = groupIntoTurns([
      msg({ id: 'answer', role: 'assistant', content: 'Done.' }),
      msg({ id: 'digest', role: 'assistant', content: '<agent_digest>Done</agent_digest>', turnDurationMs: 4200 }),
    ])
    expect(groups).toHaveLength(1)
    expect(groups[0].map((m) => [m.id, m.turnDurationMs])).toEqual([['answer', 4200]])
  })

  it('folds a tool call whose text is only a digest into the activity group', () => {
    const items = projectTurnPresentation([
      msg({ id: 'tool-a', toolCalls: [{ id: 'a', name: 'Read', input: 'a.ts' }] }),
      msg({
        id: 'tool-b',
        content: '<agent_digest>Running tests</agent_digest>',
        toolCalls: [{ id: 'b', name: 'Bash', input: 'npm test' }],
      }),
    ])
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ kind: 'activity', toolCount: 2 })
  })

  it('groups adjacent tool-only activity without hiding conversational content', () => {
    const activityA = msg({ id: 'tool-a', toolCalls: [{ id: 'a', name: 'Read', input: 'a.ts' }] })
    const activityB = msg({ id: 'tool-b', toolCalls: [{ id: 'b', name: 'Bash', input: 'npm test' }] })
    const prose = msg({
      id: 'answer',
      content: 'The tests pass.',
      toolCalls: [{ id: 'c', name: 'Read', input: 'package.json' }],
    })

    const projected = projectTurnPresentation([activityA, activityB, prose])

    expect(projected).toEqual([
      { kind: 'activity', messages: [activityA, activityB], toolCount: 2 },
      { kind: 'message', message: prose },
    ])
  })

  it('groups changed files and preserves every renderable message object exactly once', () => {
    const fileA = msg({
      id: 'diff-a',
      fileDiff: {
        fileEditId: 'turn:a.ts',
        repoRoot: '/repo',
        relPath: 'a.ts',
        changeKind: 'modify',
        oldContent: 'a',
        newContent: 'b',
        status: 'pending',
      },
    })
    const fileB = msg({
      id: 'diff-b',
      fileDiff: {
        fileEditId: 'turn:b.ts',
        repoRoot: '/repo',
        relPath: 'b.ts',
        changeKind: 'add',
        oldContent: '',
        newContent: 'b',
        status: 'pending',
      },
    })
    const approval = msg({ id: 'approval', approval: { toolName: 'Bash', detail: 'npm test', status: 'pending' } })
    const input = [fileA, fileB, approval]

    const projected = projectTurnPresentation(input)
    const output = projected.flatMap((item) => (item.kind === 'message' ? [item.message] : item.messages))

    expect(projected[0]).toEqual({ kind: 'files', messages: [fileA, fileB] })
    expect(output).toEqual(input)
    expect(output[0]).toBe(fileA)
    expect(output[1]).toBe(fileB)
    expect(output[2]).toBe(approval)
  })
})

describe('findCollapsedFilesGroupKey', () => {
  const fileA = msg({
    id: 'diff-a',
    fileDiff: {
      fileEditId: 'turn:a.ts',
      repoRoot: '/repo',
      relPath: 'a.ts',
      changeKind: 'modify',
      oldContent: 'a',
      newContent: 'b',
      status: 'pending',
    },
  })
  const fileB = msg({
    id: 'diff-b',
    fileDiff: {
      fileEditId: 'turn:b.ts',
      repoRoot: '/repo',
      relPath: 'b.ts',
      changeKind: 'add',
      oldContent: '',
      newContent: 'b',
      status: 'pending',
    },
  })
  const prose = msg({ id: 'prose', content: 'done' })
  const isTargetB = (m: ChatMessage) => m.id === 'diff-b'

  it('returns the group key when the target is inside a collapsed files group', () => {
    expect(findCollapsedFilesGroupKey([fileA, fileB, prose], isTargetB, false, new Set())).toBe('diff-a')
  })

  it('returns null when the group is already expanded (global setting on)', () => {
    expect(findCollapsedFilesGroupKey([fileA, fileB, prose], isTargetB, true, new Set())).toBeNull()
  })

  it('returns null when the group is already expanded (locally, by key)', () => {
    expect(findCollapsedFilesGroupKey([fileA, fileB, prose], isTargetB, false, new Set(['diff-a']))).toBeNull()
  })

  it('returns null when the target is not in any files group', () => {
    const isTargetProse = (m: ChatMessage) => m.id === 'prose'
    expect(findCollapsedFilesGroupKey([fileA, fileB, prose], isTargetProse, false, new Set())).toBeNull()
  })
})

describe('roleLabel', () => {
  it('labels assistant turns by the active provider', () => {
    expect(roleLabel('assistant', 'claude-code')).toBe('Claude')
    expect(roleLabel('assistant', 'codex')).toBe('Codex')
  })

  it('keeps user and system labels provider-neutral', () => {
    expect(roleLabel('user', 'codex')).toBe('You')
    expect(roleLabel('system', 'codex')).toBe('System')
  })
})

describe('followUpTarget', () => {
  const m = (id: string, role: ChatMessage['role'], content = 'x'): ChatMessage => ({ id, role, content, timestamp: 1 })
  it('picks the newest reply with text', () => {
    expect(followUpTarget([m('u', 'user'), m('a1', 'assistant'), m('a2', 'assistant', ''), m('s', 'system')])).toBe(
      'a1',
    )
  })
  it('shows nothing once the user has written after the reply', () => {
    expect(followUpTarget([m('a', 'assistant'), m('u', 'user')])).toBeUndefined()
  })
})

describe('onlyContentChanged (the streaming fast path)', () => {
  const before: ChatMessage = { id: 'a', role: 'assistant', content: 'one', timestamp: 1 }
  it('holds while the text grows', () => {
    expect(onlyContentChanged(before, { ...before, content: 'one two' })).toBe(true)
  })
  it('fails when the row gains anything else, such as an agent call', () => {
    const toolCalls = [{ id: 't', name: 'Task', input: '{}' }]
    expect(onlyContentChanged(before, { ...before, content: 'one two', toolCalls })).toBe(false)
    expect(onlyContentChanged({ ...before, toolCalls }, before)).toBe(false)
  })
})
