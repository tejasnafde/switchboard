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
  | { type: 'switch-chat'; direction: 1 | -1 }

/** `target` is the focused element (a KeyboardEvent carries it), used to leave Ctrl+Tab to a terminal. */
export type GlobalKeyInput = ShortcutKeyInput & { target?: unknown }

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
  'app.recent-chat-next': { type: 'switch-chat', direction: 1 },
  'app.recent-chat-prev': { type: 'switch-chat', direction: -1 },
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
    if (index < 0) continue
    // Ctrl+Tab is a key a shell or a TUI may use (it reaches xterm as a tab).
    if (typeof action !== 'function' && action.type === 'switch-chat' && isTerminalTarget(e.target)) return null
    return typeof action === 'function' ? action(index) : action
  }
  return null
}

/** Whether focus is inside an xterm terminal. The IDE's webview keeps its own keys, so they never reach here. */
function isTerminalTarget(target: unknown): boolean {
  const el = target as { closest?: (selector: string) => unknown } | null
  return typeof el?.closest === 'function' && el.closest('.xterm') != null
}

/** Whether a keyup ends a held Ctrl+Tab switch: Ctrl itself coming up. */
export function isChatSwitchCommitKeyup(e: Pick<KeyboardEvent, 'key'>): boolean {
  return e.key === 'Control'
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
