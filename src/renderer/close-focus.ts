/** Classify which pane ⌘W should target, by what currently holds focus. */
export type CloseFocus = 'editor' | 'terminal' | 'other'

/** Minimal shape of the bits of `Element` we touch - keeps this pure-testable. */
export interface ClosestEl {
  closest(selector: string): ClosestEl | null
}

export function classifyCloseFocus(active: ClosestEl | null): CloseFocus {
  if (!active) return 'other'
  if (active.closest('[data-ide-pane]')) return 'editor'
  if (active.closest('[data-terminal-pane]')) return 'terminal'
  // Ambiguous (e.g. <body>) - callers must not treat this as "close a terminal".
  return 'other'
}
