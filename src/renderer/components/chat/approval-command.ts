/**
 * The command an approval asks to run, whole, so the card can show exactly
 * what Approve runs. Pure; the card wraps and clamps it.
 */

/** The full command in a tool-input detail, or null when the detail has none. */
export function approvalCommand(detail: string): string | null {
  try {
    const parsed: unknown = JSON.parse(detail)
    if (parsed && typeof parsed === 'object') {
      const command = (parsed as Record<string, unknown>).command
      if (typeof command === 'string' && command) return command
      if (Array.isArray(command) && command.length > 0) return command.map(String).join(' ')
    }
    return null
  } catch {
    // Never look for a command inside other text: an agent could write one there to hide the rest.
    return null
  }
}
