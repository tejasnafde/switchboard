/** Most recently opened chats, newest first, for the Ctrl+Tab switcher. */

export const RECENT_CHATS_MAX = 20

/** `entry` moved (or added) to the front; one row per chat id, at most `max` rows. */
export function touchRecent<T extends { id: string }>(list: readonly T[], entry: T, max = RECENT_CHATS_MAX): T[] {
  return [entry, ...list.filter((e) => e.id !== entry.id)].slice(0, max)
}

/**
 * The next selected row of a switcher listing the other chats (not the open
 * one). Opening starts on the newest going forward, so one Ctrl+Tab and
 * release flips between the last two chats, or on the oldest going back.
 */
export function stepSwitcher(current: number | null, length: number, direction: 1 | -1): number {
  if (length < 1) return 0
  if (current === null) return direction === 1 ? 0 : length - 1
  return (current + direction + length) % length
}
