import { describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '../../src/shared/types'
import { actionableNotices, blockingDecision, timelineMessages } from '../../src/renderer/services/composer-notices'
const act = { label: 'Fix', onClick: vi.fn() }
describe('composer notice ordering', () => {
  it('orders actionable notices by priority and omits unavailable and disabled actions', () => {
    expect(
      actionableNotices([
        { id: 'drift', text: 'Main moved ahead', priority: 70, available: false, actions: [act] },
        { id: 'paste', text: 'Pasted as chip', priority: 80, actions: [act] },
        { id: 'offline', text: 'Offline', priority: 0, actions: [act] },
        { id: 'passive', text: 'Wait', priority: 1, actions: [] },
        { id: 'busy', text: 'Busy', priority: 1, actions: [{ ...act, disabled: true }] },
      ]).map((n) => n.id),
    ).toEqual(['offline', 'paste'])
  })
})
describe('composer blocking decisions', () => {
  const approval: ChatMessage = {
    id: 'approval_request',
    role: 'assistant',
    content: '',
    timestamp: 0,
    approval: { toolName: 'Bash', detail: 'git push', status: 'pending' },
  }
  it('docks only pending turn blockers, leaving host and agent cards inline', () => {
    expect(blockingDecision(approval)).toBe('approval')
    expect(blockingDecision({ ...approval, approval: { ...approval.approval!, status: 'accepted' } })).toBeNull()
    expect(blockingDecision({ ...approval, id: 'approval_sbmcp_test' })).toBeNull()
    expect(
      blockingDecision({
        ...approval,
        question: { requestId: 'q', status: 'pending', questions: [] },
        approval: undefined,
      }),
    ).toBe('question')
  })
  it('omits queued messages without changing the stored history', () => {
    const queued = { ...approval, id: 'queued', approval: undefined, role: 'user' as const, content: 'Follow up' }
    const history = [approval, queued]
    expect(timelineMessages(history, { queued: {} })).toEqual([approval])
    expect(history).toHaveLength(2)
    expect(timelineMessages(history, {})).toEqual(history)
  })
})
