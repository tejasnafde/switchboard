// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { formatApprovalResultMarker, parseApprovalResultMarker } from '../../src/shared/agent-approval-cards'
import { ApprovalResultRow } from '../../src/renderer/components/chat/ApprovalResultRow'
import { ToolCallBlock } from '../../src/renderer/components/chat/ToolCallBlock'
import { HubUpdateRow } from '../../src/renderer/components/hub/HubUpdateRow'

const openReviewChat = vi.fn(async () => 'agent_1_a')
vi.mock('../../src/renderer/components/reviews/review-to-chat', () => ({
  openReviewChat: (...args: unknown[]) => openReviewChat(...(args as [])),
}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let container: HTMLDivElement

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.clearAllMocks()
})

const render = (el: ReturnType<typeof createElement>) => act(() => root.render(el))
const LEAKS = /agent_\d|sbmcp_|hb_\d|Ask the user|read_child|Sent to the agent/

const startText =
  'Starting 1 child chat. Each starts in its own worktree (or the project folder) and gets its brief as its first turn:\n' +
  '- Audit webhook retries: agent_1796975262884_00f96f5f\n' +
  'This chat works in the main checkout. Merging children here changes its branch.\n' +
  'Ask the user before you merge into a branch checked out there.'

describe('an approval result row', () => {
  it('is one quiet line with Open, never the ids or instructions an older row stored', async () => {
    const row = parseApprovalResultMarker(
      formatApprovalResultMarker({
        requestId: 'sbmcp_1_ab',
        title: 'Start child chats',
        outcome: 'done',
        text: startText,
        delivery: 'queue',
      }),
    )!
    render(createElement(ApprovalResultRow, { row, messageId: 'apr_sbmcp_1_ab', sessionId: 'parent' }))
    const el = container.querySelector('[data-testid="approval-result-row"]')!
    expect(el.textContent).toContain('Start child chats · Done')
    expect(el.textContent).toContain('Started 1 child chat: Audit webhook retries')
    expect(el.textContent).not.toMatch(LEAKS)
    expect(el.getAttribute('role')).toBeNull()
    const open = container.querySelector('button[aria-label="Open Audit webhook retries"]') as HTMLButtonElement
    await act(async () => open.click())
    expect(openReviewChat).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'agent_1796975262884_00f96f5f', title: 'Audit webhook retries' }),
      'local',
    )
  })

  it('is an alert when the write failed', () => {
    render(
      createElement(ApprovalResultRow, {
        row: {
          requestId: 'sbmcp_2_ab',
          title: 'Reply to a review conversation',
          outcome: 'failed',
          text: 'Posting failed: 502. Tell the user rather than asking again.',
          delivery: 'turn',
        },
        messageId: 'm',
      }),
    )
    const el = container.querySelector('[data-testid="approval-result-row"]')!
    expect(el.getAttribute('role')).toBe('alert')
    expect(el.textContent).toBe('Reply to a review conversation · FailedPosting failed: 502.')
  })
})

describe('a start_children tool row', () => {
  it('reads as what started, with Open, and does not expand to the raw result', () => {
    render(
      createElement(ToolCallBlock, {
        toolCall: { id: 't', name: 'mcp__switchboard__start_children', input: '{}', output: startText },
        sessionId: 'parent',
      }),
    )
    const el = container.querySelector('[data-testid="hub-tool-result"]')!
    expect(el.textContent).toBe('Started 1 child chat: Audit webhook retriesOpen')
    expect(container.querySelector('[aria-expanded]')).toBeNull()
  })

  it('leaves any other tool as it was', () => {
    render(
      createElement(ToolCallBlock, { toolCall: { id: 't', name: 'Bash', input: '{"command":"ls"}', output: 'a' } }),
    )
    expect(container.querySelector('[data-testid="hub-tool-result"]')).toBeNull()
    expect(container.querySelector('[aria-expanded="false"]')).not.toBeNull()
  })
})

describe('a child update', () => {
  it('is a divider line per child that opens to the whole summary', () => {
    render(
      createElement(HubUpdateRow, {
        entries: [
          { childId: 'agent_1_a', title: 'Audit', kind: 'report', summary: 'Two senders retry.\nPatch is ready.' },
        ],
        messageId: 'm',
        sessionId: 'parent',
      }),
    )
    const trigger = container.querySelector('button[aria-expanded="false"]') as HTMLButtonElement
    expect(trigger.textContent).toBe('Reported: Audit · Two senders retry.')
    expect(container.textContent).not.toContain('Patch is ready.')
    act(() => trigger.click())
    expect(container.textContent).toContain('Patch is ready.')
  })
})
