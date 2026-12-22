export interface ComposerHandle {
  focus(atEnd?: boolean): void
  /** Sends the draft again when it is still the message that failed to send. False: it is not. */
  resend?(): boolean
}

const composers = new Map<string, ComposerHandle>()

export function registerComposer(sessionId: string, handle: ComposerHandle): () => void {
  composers.set(sessionId, handle)
  return () => {
    if (composers.get(sessionId) === handle) composers.delete(sessionId)
  }
}

/** `atEnd`: put the caret after everything, where text just appended to the draft ends. */
export function focusComposer(sessionId: string, atEnd?: boolean): boolean {
  const handle = composers.get(sessionId)
  if (!handle) return false
  handle.focus(atEnd)
  return true
}

export function resendFailedDraft(sessionId: string): boolean {
  return composers.get(sessionId)?.resend?.() ?? false
}

export function clearComposerRegistry(): void {
  composers.clear()
}
