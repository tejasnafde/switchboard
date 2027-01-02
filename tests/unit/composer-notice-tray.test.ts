// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import type { ChatMessage } from '../../src/shared/types'
import { ApprovalCard } from '../../src/renderer/components/chat/ApprovalCard'
import { PlanCard } from '../../src/renderer/components/chat/PlanCard'
import { QuestionCard } from '../../src/renderer/components/chat/QuestionCard'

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
  vi.useRealTimers()
})
const button = (label: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!
const approval: ChatMessage = {
  id: 'approval_req',
  role: 'assistant',
  content: '',
  timestamp: 0,
  approval: { toolName: 'Bash', detail: '{"command":"git push origin branch"}', status: 'pending' },
}

describe('composer decisions', () => {
  it('prevents a send double-click from turning into Stop while the send settles', async () => {
    const { ComposerSendButton } = await import('../../src/renderer/components/chat/ComposerSendButton')
    const send = vi.fn()
    const stop = vi.fn()
    const props = {
      running: true,
      empty: false,
      disabled: false,
      submitting: false,
      canSend: true,
      label: 'Queue',
      tooltip: 'Queue',
      onSend: send,
      onStop: stop,
    }
    act(() => root.render(createElement(ComposerSendButton, props)))
    act(() => button('')?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })))
    expect(send).toHaveBeenCalledOnce()
    act(() => root.render(createElement(ComposerSendButton, { ...props, empty: true, submitting: true })))
    expect(container.querySelector('button')?.disabled).toBe(true)
    act(() => root.render(createElement(ComposerSendButton, { ...props, empty: true })))
    act(() => container.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 })))
    expect(stop).not.toHaveBeenCalled()
    act(() => container.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })))
    expect(stop).toHaveBeenCalledOnce()
  })

  it('keeps inline slash and file pickers outside the composer surface visible', () => {
    const input = readFileSync('src/renderer/components/chat/ChatInput.tsx', 'utf8')
    expect(input.match(/className="chat-composer[^"]*/)?.[0]).not.toContain('overflow-hidden')
  })

  it('gives approval the only filled action and keeps Deny quiet', async () => {
    const decide = vi.fn()
    act(() => root.render(createElement(ApprovalCard, { message: approval, onDecide: decide })))
    expect(button('Approve once').className).toContain('bg-primary-fill')
    expect(button('Deny').className).not.toContain('bg-destructive-fill')
    expect(button('Deny').className).toContain('bg-transparent')
    await act(async () => {
      button('Approve once').click()
      button('Approve once').click()
    })
    expect(decide).toHaveBeenCalledTimes(1)
  })

  it('shows the whole command, wrapped, above the buttons', () => {
    const command = `git push origin ${'feature/long-branch-name-'.repeat(12)}end --force-with-lease`
    const long = { ...approval, approval: { ...approval.approval!, detail: JSON.stringify({ command }, null, 2) } }
    act(() => root.render(createElement(ApprovalCard, { message: long, onDecide: vi.fn() })))
    const shown = container.querySelector('[data-testid="approval-command"] pre')!
    expect(shown.textContent).toBe(command)
    expect(shown.className).toContain('whitespace-pre-wrap')
    const approve = button('Approve once')
    expect(shown.compareDocumentPosition(approve) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
  it('resolves an iterated plan and removes both live actions', () => {
    const reject = vi.fn()
    act(() =>
      root.render(
        createElement(PlanCard, {
          plan: { id: 'plan', markdown: 'Do the work' },
          onApprove: vi.fn(),
          onReject: reject,
        }),
      ),
    )
    expect(button('Implement Plan').className).toContain('bg-primary-fill')
    act(() => button('Iterate').click())
    expect(container.textContent).toContain('Iterating')
    expect(button('Implement Plan')).toBeUndefined()
    expect(reject).toHaveBeenCalledTimes(1)
  })
  it('pages through an answered card so every answer stays readable', () => {
    const q = (id: string, text: string) => ({
      id,
      header: id,
      question: text,
      multiSelect: false,
      options: [{ label: 'One' }, { label: 'Two' }],
    })
    act(() =>
      root.render(
        createElement(QuestionCard, {
          question: {
            requestId: 'q',
            status: 'answered',
            answers: [['One'], ['Two']],
            questions: [q('q1', 'First?'), q('q2', 'Second?')],
          },
        }),
      ),
    )
    expect(container.textContent).toContain('First?')
    act(() => button('Next').click())
    expect(container.textContent).toContain('Second?')
    expect(button('Next').disabled).toBe(true)
    act(() => button('Back').click())
    expect(container.textContent).toContain('First?')
  })
  it('keeps number-key question answering available in the tray', async () => {
    vi.useFakeTimers()
    const answer = vi.fn()
    act(() =>
      root.render(
        createElement(QuestionCard, {
          question: {
            requestId: 'q',
            status: 'pending',
            questions: [
              {
                id: 'q1',
                header: 'Choose',
                question: 'Which?',
                multiSelect: false,
                options: [{ label: 'One' }, { label: 'Two' }],
              },
            ],
          },
          onAnswer: answer,
        }),
      ),
    )
    expect(button('Submit').className).toContain('bg-primary-fill')
    act(() => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true })))
    await act(async () => {
      vi.advanceTimersByTime(200)
    })
    expect(answer).toHaveBeenCalledWith([['Two']])
  })
  it('uses one composer queue and a palette entry for the removed hub chip', () => {
    const panel = readFileSync('src/renderer/components/chat/ChatPanel.tsx', 'utf8')
    expect(panel).not.toContain('<HubChip')
    expect(panel).not.toContain('<QueuedTurnBar')
    expect(panel).toContain('<ComposerActionTray')
    expect(readFileSync('src/renderer/components/CommandPalette.tsx', 'utf8')).toContain('chat.open-hub')
  })
})

describe('notice list and dock', () => {
  it('keeps a notice mounted while its own action is busy', async () => {
    const { ComposerNoticeLine } = await import('../../src/renderer/components/chat/ComposerNoticeLine')
    const notice = {
      id: 'limit',
      priority: 10,
      text: 'Usage limit',
      actions: [{ label: 'Resume now', onClick: vi.fn() }],
    }
    act(() => root.render(createElement(ComposerNoticeLine, { notices: [notice] })))
    const line = container.querySelector('[data-composer-notice]')
    button('Resume now').focus()
    act(() =>
      root.render(
        createElement(ComposerNoticeLine, {
          notices: [{ ...notice, busy: true, actions: [{ ...notice.actions[0], disabled: true }] }],
        }),
      ),
    )
    expect(container.querySelector('[data-composer-notice]')).toBe(line)
    expect(button('Resume now')?.getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement).toBe(button('Resume now'))
  })

  it('announces a send failure even behind a higher-priority actionable notice', async () => {
    const { ComposerNoticeLine } = await import('../../src/renderer/components/chat/ComposerNoticeLine')
    act(() => root.render(createElement(ComposerNoticeLine, { notices: [] })))
    const region = container.querySelector('[role="alert"]')
    expect(region).not.toBeNull()
    act(() =>
      root.render(
        createElement(ComposerNoticeLine, {
          notices: [
            {
              id: 'offline',
              text: 'Machine offline',
              priority: 0,
              actions: [{ label: 'Reconnect', onClick: vi.fn() }],
            },
            {
              id: 'error',
              text: 'Send failed',
              priority: 25,
              alert: true,
              actions: [{ label: 'Restore', onClick: vi.fn() }],
            },
          ],
        }),
      ),
    )
    expect(region?.textContent).toBe('Send failed')
  })

  it('shows and takes back a local queued send before the opening chat has a store session', async () => {
    const { QueuedFollowUps } = await import('../../src/renderer/components/chat/QueuedFollowUps')
    const { useAgentStore } = await import('../../src/renderer/stores/agent-store')
    const { holdSend, resetHeldSendsForTests, hasHeldSends } = await import('../../src/renderer/services/held-sends')
    resetHeldSendsForTests()
    useAgentStore.setState({ sessions: [] })
    holdSend('opening', { message: 'Wait for this chat' })
    act(() => root.render(createElement(QueuedFollowUps, { sessionId: 'opening', provider: 'claude-code' })))
    expect(container.textContent).toContain('Wait for this chat')
    const takeBack = container.querySelector<HTMLButtonElement>('[aria-label="Take back"]')!
    await act(async () => takeBack.click())
    expect(hasHeldSends('opening')).toBe(false)
    expect(container.textContent).toBe('')
    resetHeldSendsForTests()
  })

  it('shows the error of an action in place of the text, on one line', async () => {
    const { QueuedFollowUps } = await import('../../src/renderer/components/chat/QueuedFollowUps')
    const { useAgentStore } = await import('../../src/renderer/stores/agent-store')
    useAgentStore.setState({ sessions: [] })
    useAgentStore.getState().addSession({
      id: 'late',
      type: 'claude-code',
      status: 'running',
      queuedTurns: { q1: { threadId: 'late', messageId: 'q1', text: 'Retry', queuedAt: 1 } },
    })
    const answer = { ok: false, reason: 'not-found', message: 'This message already started.' }
    vi.stubGlobal('api', { provider: { cancelQueuedTurn: async () => answer } })
    act(() => root.render(createElement(QueuedFollowUps, { sessionId: 'late', provider: 'claude-code' })))
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Take back"]')!.click())
    const errors = container.querySelectorAll('[data-queue-error]')
    expect([...errors].map((e) => e.textContent)).toEqual(['This message already started.'])
    expect(errors[0].className).toContain('truncate')
    vi.unstubAllGlobals()
  })

  it('shows why the head queued message failed', async () => {
    const { QueuedFollowUps } = await import('../../src/renderer/components/chat/QueuedFollowUps')
    const { useAgentStore } = await import('../../src/renderer/stores/agent-store')
    useAgentStore.setState({ sessions: [] })
    useAgentStore.getState().addSession({
      id: 'failed',
      type: 'claude-code',
      status: 'idle',
      queuedTurns: {
        q1: { threadId: 'failed', messageId: 'q1', text: 'Retry', queuedAt: 1, failed: 'Could not connect to agent' },
      },
    })
    act(() => root.render(createElement(QueuedFollowUps, { sessionId: 'failed', provider: 'claude-code' })))
    expect(container.querySelector('[data-queue-error]')?.textContent).toContain('Could not connect to agent')
    act(() => useAgentStore.setState({ sessions: [] }))
  })

  it('keeps every queued message reachable after removing timeline duplicates', async () => {
    const { QueuedFollowUps } = await import('../../src/renderer/components/chat/QueuedFollowUps')
    const { useAgentStore } = await import('../../src/renderer/stores/agent-store')
    useAgentStore.setState({ sessions: [] })
    useAgentStore.getState().addSession({
      id: 'queue-chat',
      type: 'claude-code',
      status: 'running',
      queuedTurns: Object.fromEntries(
        [1, 2, 3, 4].map((i) => [
          `q${i}`,
          { threadId: 'queue-chat', messageId: `q${i}`, text: `Follow up ${i}`, queuedAt: i },
        ]),
      ),
    })
    act(() => root.render(createElement(QueuedFollowUps, { sessionId: 'queue-chat', provider: 'claude-code' })))
    const all = container.querySelector<HTMLButtonElement>('[aria-label="All queued messages"]')
    expect(all).not.toBeNull()
    act(() => all!.click())
    expect(document.body.textContent).toContain('Follow up 4')
    expect(document.body.querySelectorAll('[data-queued-chip="q4"] button[aria-label="Take back"]')).toHaveLength(1)
    act(() => useAgentStore.setState({ sessions: [] }))
  })

  it('shows one notice with an action and dismisses from the full popover list', async () => {
    const { ComposerNoticeLine } = await import('../../src/renderer/components/chat/ComposerNoticeLine')
    const reconnect = vi.fn()
    const compact = vi.fn()
    act(() =>
      root.render(
        createElement(ComposerNoticeLine, {
          notices: [
            {
              id: 'compact',
              priority: 70,
              text: 'Resume with less context',
              actions: [{ label: 'Compact', onClick: compact }],
            },
            {
              id: 'offline',
              priority: 0,
              text: 'Machine offline',
              actions: [{ label: 'Reconnect', onClick: reconnect }],
            },
          ],
        }),
      ),
    )
    expect(container.textContent).toContain('Machine offline')
    expect(container.textContent).not.toContain('Resume with less context')
    expect(container.querySelector('[data-composer-notice]')?.className).not.toMatch(/border|bg-/)
    act(() => button('Reconnect').click())
    expect(reconnect).toHaveBeenCalledOnce()
    act(() => button('1 more').click())
    expect(document.body.textContent).toContain('Resume with less context')
    act(() => button('Dismiss').click())
    expect(container.textContent).toContain('Resume with less context')
    expect(container.textContent).not.toContain('Machine offline')
  })
  it('shows a new occurrence after a dismissed notice clears', async () => {
    const { ComposerNoticeLine } = await import('../../src/renderer/components/chat/ComposerNoticeLine')
    const notice = {
      id: 'model',
      priority: 10,
      text: 'Model retired',
      actions: [{ label: 'Use default', onClick: vi.fn() }],
    }
    act(() => root.render(createElement(ComposerNoticeLine, { notices: [notice] })))
    act(() => button('More').click())
    act(() => button('Dismiss').click())
    expect(container.textContent).toBe('')
    act(() => root.render(createElement(ComposerNoticeLine, { notices: [] })))
    act(() => root.render(createElement(ComposerNoticeLine, { notices: [notice] })))
    expect(container.textContent).toContain('Model retired')
  })

  it('hides a notice with no available action', async () => {
    const { ComposerNoticeLine } = await import('../../src/renderer/components/chat/ComposerNoticeLine')
    act(() =>
      root.render(
        createElement(ComposerNoticeLine, {
          notices: [
            {
              id: 'drift',
              priority: 0,
              text: 'Main moved ahead',
              available: false,
              actions: [{ label: 'Follow', onClick: vi.fn() }],
            },
          ],
        }),
      ),
    )
    expect(container.textContent).toBe('')
  })
  it('docks pending provider decisions and excludes nonblocking agent cards', async () => {
    const { ComposerActionTray } = await import('../../src/renderer/components/chat/ComposerActionTray')
    const decide = vi.fn()
    act(() =>
      root.render(
        createElement(ComposerActionTray, {
          messages: [approval, { ...approval, id: 'approval_sbmcp_agent' }],
          onApproval: decide,
          onAnswerQuestion: vi.fn(),
        }),
      ),
    )
    expect(container.querySelectorAll('[data-composer-decision]')).toHaveLength(1)
    expect(container.textContent).toContain('git push origin branch')
    await act(async () => button('Deny').click())
    expect(decide).toHaveBeenCalledWith('req', 'deny', undefined, undefined)
  })
})
