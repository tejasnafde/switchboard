import { describe, expect, it } from 'vitest'
import { terminalClipboardAction } from '../../src/renderer/services/terminal-clipboard-keys'

const key = (
  k: string,
  mods: Partial<{ ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean }> = {},
) => ({
  key: k,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  metaKey: false,
  ...mods,
})

describe('terminalClipboardAction', () => {
  it('pastes on Ctrl+V and Ctrl+Shift+V on Windows', () => {
    expect(terminalClipboardAction(key('v', { ctrlKey: true }), 'windows', false)).toBe('paste')
    expect(terminalClipboardAction(key('V', { ctrlKey: true, shiftKey: true }), 'windows', false)).toBe('paste')
  })

  it('uses only Ctrl+Shift on Linux, so Ctrl+V and Ctrl+C reach the shell', () => {
    expect(terminalClipboardAction(key('V', { ctrlKey: true, shiftKey: true }), 'linux', false)).toBe('paste')
    expect(terminalClipboardAction(key('C', { ctrlKey: true, shiftKey: true }), 'linux', true)).toBe('copy')
    expect(terminalClipboardAction(key('v', { ctrlKey: true }), 'linux', false)).toBeNull()
    expect(terminalClipboardAction(key('c', { ctrlKey: true }), 'linux', true)).toBeNull()
  })

  it('copies on Ctrl+C only while text is selected', () => {
    expect(terminalClipboardAction(key('c', { ctrlKey: true }), 'windows', true)).toBe('copy')
    expect(terminalClipboardAction(key('C', { ctrlKey: true, shiftKey: true }), 'windows', true)).toBe('copy')
    expect(terminalClipboardAction(key('c', { ctrlKey: true }), 'windows', false)).toBeNull()
  })

  it('leaves macOS, plain keys and Ctrl+Alt combinations to xterm', () => {
    expect(terminalClipboardAction(key('v', { ctrlKey: true }), 'mac', false)).toBeNull()
    expect(terminalClipboardAction(key('v'), 'windows', false)).toBeNull()
    expect(terminalClipboardAction(key('v', { ctrlKey: true, altKey: true }), 'windows', false)).toBeNull()
  })
})
