import {
  activeShortcuts,
  currentPlatform,
  formatBinding,
  matchesBinding,
  matchShortcut,
  type ShortcutCommand,
  type ShortcutKeyInput,
  type ShortcutPlatform,
} from '@shared/shortcuts'

export type GlobalKeyAction =
  | { type: 'toggle-sidebar' }
  | { type: 'toggle-sidebar-projects' }
  | { type: 'toggle-data-science' }
  | { type: 'toggle-terminal' }
  | { type: 'toggle-right-pane' }
  | { type: 'new-chat' }
  | { type: 'toggle-palette' }
  | { type: 'toggle-search' }
  | { type: 'go-to-chat' }
  | { type: 'toggle-usage' }
  | { type: 'new-terminal-window'; direction: 'column' | 'row' }
  | { type: 'interrupt' }
  | { type: 'context-bridge' }
  | { type: 'quick-prompt' }
  | { type: 'toggle-chat-details' }
  | { type: 'new-terminal-tab' }
  | { type: 'cycle-tab'; direction: 'next' | 'prev' }
  | { type: 'focus-direction'; direction: 'left' | 'right' | 'up' | 'down' }
  | { type: 'focus-window'; index: number }

export type GlobalKeyInput = ShortcutKeyInput

const ACTIONS: Record<string, GlobalKeyAction | ((index: number) => GlobalKeyAction)> = {
  'app.toggle-sidebar': { type: 'toggle-sidebar' },
  'app.toggle-sidebar-projects': { type: 'toggle-sidebar-projects' },
  'app.toggle-data-science': { type: 'toggle-data-science' },
  'app.toggle-terminal': { type: 'toggle-terminal' },
  'app.toggle-right-pane': { type: 'toggle-right-pane' },
  'chat.new': { type: 'new-chat' },
  'app.command-palette': { type: 'toggle-palette' },
  'app.search': { type: 'toggle-search' },
  'app.go-to-chat': { type: 'go-to-chat' },
  'app.usage': { type: 'toggle-usage' },
  'terminal.new-window-right': { type: 'new-terminal-window', direction: 'row' },
  'terminal.new-window-below': { type: 'new-terminal-window', direction: 'column' },
  'chat.interrupt': { type: 'interrupt' },
  'chat.context-bridge': { type: 'context-bridge' },
  'chat.quick-prompt': { type: 'quick-prompt' },
  'chat.details': { type: 'toggle-chat-details' },
  'terminal.new-tab': { type: 'new-terminal-tab' },
  'terminal.next-tab': { type: 'cycle-tab', direction: 'next' },
  'terminal.prev-tab': { type: 'cycle-tab', direction: 'prev' },
  'terminal.focus-left': { type: 'focus-direction', direction: 'left' },
  'terminal.focus-right': { type: 'focus-direction', direction: 'right' },
  'terminal.focus-up': { type: 'focus-direction', direction: 'up' },
  'terminal.focus-down': { type: 'focus-direction', direction: 'down' },
  'terminal.focus-window': (index) => ({ type: 'focus-window', index }),
}

/**
 * Which app-wide shortcut a keydown is, or null. On macOS `Mod` is ⌘ only, so
 * Ctrl+K / Ctrl+J / Ctrl+B reach the focused terminal or text field instead
 * of firing an app command (this listener runs in the window capture phase,
 * ahead of xterm).
 */
export function resolveGlobalKeydown(
  e: GlobalKeyInput,
  platform: ShortcutPlatform = currentPlatform(),
  commands: readonly ShortcutCommand[] = activeShortcuts(),
): GlobalKeyAction | null {
  for (const [id, action] of Object.entries(ACTIONS)) {
    const index = matchShortcut(e, id, platform, commands)
    if (index >= 0) return typeof action === 'function' ? action(index) : action
  }
  return null
}

export const UNDO_BINDING = 'Mod+Z'

/** What a screen reader says for the undo keys: "Cmd+Z" on a Mac, "Ctrl+Z" elsewhere. */
export function undoKeyName(platform: ShortcutPlatform = currentPlatform()): string {
  return platform === 'mac' ? 'Cmd+Z' : formatBinding(UNDO_BINDING, platform)
}

/** Whether the element takes typing, so Cmd+Z belongs to its own text undo (a terminal's input is a textarea). */
function isTextEntry(target: unknown): boolean {
  const el = target as { tagName?: string; isContentEditable?: boolean } | null
  if (!el) return false
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable === true
}

/**
 * Whether a keydown undoes the last sidebar action: Cmd+Z (Ctrl+Z off a Mac)
 * while focus is not in a text field, an editor or a terminal. The IDE's
 * webview keeps its own keys, so they never reach this window.
 */
export function isUndoKeydown(
  e: GlobalKeyInput,
  activeElement: unknown,
  platform: ShortcutPlatform = currentPlatform(),
): boolean {
  return matchesBinding(e, UNDO_BINDING, platform) && !isTextEntry(activeElement)
}
