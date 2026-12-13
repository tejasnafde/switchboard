/**
 * Opens the chat composer's agent picker from elsewhere in the chat, such as
 * the usage limit row's "Switch agent" hint. Only the composer's picker
 * listens; the triage dialog's picker does not.
 */
const EVENT = 'sb-open-agent-picker'

export function requestAgentPicker(): void {
  window.dispatchEvent(new Event(EVENT))
}

export function onAgentPickerRequest(open: () => void): () => void {
  window.addEventListener(EVENT, open)
  return () => window.removeEventListener(EVENT, open)
}
