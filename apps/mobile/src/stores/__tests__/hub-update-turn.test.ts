/**
 * A hub parent's turn carries the child updates in front of what the user
 * typed. Only the typed words belong in the bubble; the chat shows the stored
 * `[[sb:hub-update]]` row for the updates themselves.
 */
import { useChatStore, threadKey } from '../chat'

const TURN = [
  '<switchboard-hub-update>',
  'Parser fix (reported): Split the blocks out.',
  'read_child { childId: "agent_1", at: "call_7" }',
  'transcript: /Users/me/.claude/projects/a.jsonl',
  '</switchboard-hub-update>',
  '',
  'thanks, now ship it',
].join('\n')

beforeEach(() => {
  useChatStore.setState({ threads: {} })
})

test('a live turn carrying child updates shows only what the user typed', () => {
  useChatStore.getState().ingestNow('mac', {
    type: 'user.message',
    threadId: 't1',
    text: TURN,
    at: 1,
    origin: 'desktop-1',
  })
  const items = useChatStore.getState().threads[threadKey('mac', 't1')]?.items ?? []
  expect(items).toHaveLength(1)
  expect(items[0]).toMatchObject({ kind: 'user', text: 'thanks, now ship it' })
})

test('the stored update row arrives live as a card, not as a neutral notice', () => {
  const content =
    '[[sb:hub-update]] {"entries":[' +
    '{"childId":"agent_1","title":"Parser fix","kind":"report","summary":"Split the blocks out."},' +
    '{"childId":"agent_2","title":"Event handling","kind":"question","summary":"Which header?"}]}'
  useChatStore.getState().ingestNow('mac', {
    type: 'approval.result',
    threadId: 't1',
    messageId: 'hubupdate_1',
    requestId: 'hubupdate_1',
    content,
    at: 1,
  })
  const items = useChatStore.getState().threads[threadKey('mac', 't1')]?.items ?? []
  expect(items).toEqual([
    {
      kind: 'notice',
      id: 'h-hubupdate_1',
      text:
        'Updates from child chats (2): Parser fix · Reported: Split the blocks out.\n' +
        'Event handling · Asked a question: Which header?',
    },
  ])
})

test('a turn that is only child updates shows no bubble', () => {
  useChatStore.getState().ingestNow('mac', {
    type: 'user.message',
    threadId: 't1',
    text: TURN.slice(0, TURN.indexOf('</switchboard-hub-update>') + '</switchboard-hub-update>'.length),
    at: 2,
    origin: 'desktop-2',
  })
  expect(useChatStore.getState().threads[threadKey('mac', 't1')]?.items ?? []).toHaveLength(0)
})

test('a replayed turn whose rows are all generated adds them once', () => {
  const notice = [
    '<task-notification>',
    '<task-id>t1</task-id>',
    '<status>completed</status>',
    '<summary>Ran "npm test"</summary>',
    '</task-notification>',
  ].join('\n')
  const event = { type: 'user.message' as const, threadId: 't1', text: notice, at: 3, origin: 'desktop-3' }
  useChatStore.getState().ingestNow('mac', event)
  useChatStore.getState().ingestNow('mac', event)
  const items = useChatStore.getState().threads[threadKey('mac', 't1')]?.items ?? []
  expect(items.map((i) => i.kind)).toEqual(['synthetic'])
})
