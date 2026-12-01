import { describe, it, expect } from 'vitest'
import type { FeedItem } from '../../apps/mobile/src/stores/chat'
import { foldSwitchItems, pendingSwitch, systemRowItem } from '../../apps/mobile/src/lib/thread-history'

const user = (id: string): FeedItem => ({ kind: 'user', id, text: 'hi' }) as FeedItem
const names = { currentAgent: 'Claude Code', resolveAccount: (id: string) => ({ 'claude-tejas': 'Tejas' })[id] }

describe('phone switch rows', () => {
  it('shows the markers before a sent message as one notice', () => {
    const items = [
      user('u1'),
      systemRowItem('a', '[[sb:agent-switched]] Codex → Claude Code'),
      systemRowItem('b', '[[sb:instance-rotated]] previous instance → claude-tejas'),
      systemRowItem('c', '[[sb:context-handoff]] Codex → Claude Code'),
      user('u2'),
    ]
    expect(foldSwitchItems(items, names)).toEqual([
      items[0],
      {
        kind: 'notice',
        id: 'h-c',
        text: '⇄ Switched to Claude Code · Tejas (from Codex) · earlier chat sent as context',
      },
      items[4],
    ])
    expect(pendingSwitch(items, names)).toBeNull()
  })

  it('hides a switch nothing was sent after and reports it as pending', () => {
    const items = [user('u1'), systemRowItem('b', '[[sb:instance-rotated]] Work → claude-tejas')]
    expect(foldSwitchItems(items, names)).toEqual([items[0]])
    expect(pendingSwitch(items, names)).toMatchObject({ fromAccount: 'Work', toAccount: 'Tejas', agent: 'Claude Code' })
  })

  it('leaves other notices alone', () => {
    const items = [systemRowItem('p', '[[sb:peer-sent]] A → B'), user('u1')]
    expect(foldSwitchItems(items, names)).toBe(items)
  })
})
