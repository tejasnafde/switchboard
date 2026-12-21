import { describe, expect, it } from 'vitest'
import { stepSwitcher, touchRecent } from '../../src/renderer/services/recent-chats'
import { isChatSwitchCommitKeyup, resolveGlobalKeydown } from '../../src/renderer/services/global-keybindings'
import { SHORTCUTS } from '../../src/shared/shortcuts'

const key = (over: Partial<Parameters<typeof resolveGlobalKeydown>[0]>) => ({
  key: 'Tab',
  code: 'Tab',
  metaKey: false,
  ctrlKey: true,
  shiftKey: false,
  altKey: false,
  ...over,
})

describe('recent chats list', () => {
  it('moves a reopened chat to the front without duplicating it', () => {
    let list = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
    list = touchRecent(list, { id: 'c' })
    expect(list.map((e) => e.id)).toEqual(['c', 'a', 'b'])
    list = touchRecent(list, { id: 'd' })
    expect(list.map((e) => e.id)).toEqual(['d', 'c', 'a', 'b'])
  })

  it('keeps at most max rows', () => {
    const list = touchRecent([{ id: 'a' }, { id: 'b' }], { id: 'c' }, 2)
    expect(list.map((e) => e.id)).toEqual(['c', 'a'])
  })

  it('opens on the newest going forward, the oldest going back, and wraps', () => {
    expect(stepSwitcher(null, 3, 1)).toBe(0)
    expect(stepSwitcher(null, 3, -1)).toBe(2)
    expect(stepSwitcher(2, 3, 1)).toBe(0)
    expect(stepSwitcher(0, 3, -1)).toBe(2)
  })
})

describe('Ctrl+Tab resolver', () => {
  for (const platform of ['mac', 'other'] as const) {
    it(`Ctrl+Tab and Ctrl+Shift+Tab switch chats on ${platform}`, () => {
      expect(resolveGlobalKeydown(key({}), platform, SHORTCUTS)).toEqual({ type: 'switch-chat', direction: 1 })
      expect(resolveGlobalKeydown(key({ shiftKey: true }), platform, SHORTCUTS)).toEqual({
        type: 'switch-chat',
        direction: -1,
      })
    })
  }

  it('Cmd+Tab on a Mac is not a chat switch', () => {
    expect(resolveGlobalKeydown(key({ ctrlKey: false, metaKey: true }), 'mac', SHORTCUTS)).toBeNull()
  })

  it('leaves Ctrl+Tab to a focused terminal', () => {
    const inXterm = { closest: (sel: string) => (sel === '.xterm' ? {} : null) }
    const inComposer = { closest: () => null }
    expect(resolveGlobalKeydown(key({ target: inXterm }), 'mac', SHORTCUTS)).toBeNull()
    expect(resolveGlobalKeydown(key({ target: inComposer }), 'mac', SHORTCUTS)).toEqual({
      type: 'switch-chat',
      direction: 1,
    })
  })

  it('releasing Ctrl commits, other keys do not', () => {
    expect(isChatSwitchCommitKeyup({ key: 'Control' })).toBe(true)
    expect(isChatSwitchCommitKeyup({ key: 'Tab' })).toBe(false)
    expect(isChatSwitchCommitKeyup({ key: 'Shift' })).toBe(false)
  })
})
