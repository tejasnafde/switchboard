import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { useQueuedSwitchStore } from '../../src/renderer/stores/queued-switch-store'

const store = () => useQueuedSwitchStore.getState()

describe('account switch picked while a turn runs', () => {
  beforeEach(() => useQueuedSwitchStore.setState({ queued: {} }))

  it('waits while the turn runs and applies once when it ends', () => {
    store().queue('t1', 'claude-personal', 'Personal')
    expect(store().take('t1', true)).toBeUndefined()
    expect(store().queued.t1).toMatchObject({ account: 'Personal' })
    expect(store().take('t1', false)).toMatchObject({ instanceId: 'claude-personal' })
    expect(store().take('t1', false)).toBeUndefined()
  })

  it('Undo cancels it', () => {
    store().queue('t1', 'claude-personal', 'Personal')
    store().cancel('t1')
    expect(store().take('t1', false)).toBeUndefined()
  })
})

describe('ChatPanel profile switch wiring', () => {
  const panel = readFileSync(resolve(__dirname, '../../src/renderer/components/chat/ChatPanel.tsx'), 'utf8')

  it('queues instead of refusing when the turn runs, and waits while the chat opens', () => {
    expect(panel).toContain('if (!sessionId || opening || wait?.pending) return')
    expect(panel).toMatch(/if \(turnRunning\(\)\) \{\s*queued\.queue\(/)
    expect(panel).toMatch(/result\.code === 'busy' && turnRunning\(\)\) \{\s*queued\.queue\(/)
  })

  it('shows a real failure once, in the composer status line only', () => {
    expect(panel).not.toContain('profile_error_')
    expect(panel).toContain('`Could not switch to ${account}: ${result.message}`')
  })
})
