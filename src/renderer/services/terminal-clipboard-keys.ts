import type { LocalOs } from '@shared/local-os'

export type TerminalClipboardAction = 'paste' | 'copy' | null

interface KeyInput {
  key: string
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
  metaKey: boolean
}

/**
 * Windows and Linux terminals paste on Ctrl+V and Ctrl+Shift+V, and copy on
 * Ctrl+C (or Ctrl+Shift+C) while text is selected. Ctrl+C with no selection
 * stays an interrupt. macOS uses Cmd, which xterm and the Edit menu handle.
 */
export function terminalClipboardAction(e: KeyInput, os: LocalOs, hasSelection: boolean): TerminalClipboardAction {
  if (os === 'mac' || !e.ctrlKey || e.altKey || e.metaKey) return null
  const key = e.key.toLowerCase()
  if (key === 'v') return 'paste'
  if (key === 'c' && hasSelection) return 'copy'
  return null
}
