/**
 * Opens the Usage view from anywhere (Settings sidebar, Accounts, chat
 * Details, the main sidebar) without prop drilling: App listens for the event.
 */
export const OPEN_USAGE_EVENT = 'sb:open-usage'

export function openUsage(): void {
  window.dispatchEvent(new CustomEvent(OPEN_USAGE_EVENT))
}
