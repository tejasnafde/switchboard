/**
 * `onCloseAutoFocus` for a menu whose items can move focus (a new terminal, a
 * closed drawer): the trigger takes focus back only when nothing else has it.
 */
export function keepMovedFocus(event: Event): void {
  if (document.activeElement && document.activeElement !== document.body) event.preventDefault()
}

export const COMPOSER_SELECTOR = '[data-chat-panel] [contenteditable="true"]'

/**
 * Where focus goes when an overlay with no trigger closes: the element that
 * had focus when it opened, or the chat composer when that element is gone
 * or was only <body> (the overlay opened from a shortcut, or from another
 * overlay that had already closed).
 */
export function focusReturnTarget(saved: Element | null): HTMLElement | null {
  if (saved instanceof HTMLElement && saved !== document.body && saved.isConnected) return saved
  return document.querySelector<HTMLElement>(COMPOSER_SELECTOR)
}
