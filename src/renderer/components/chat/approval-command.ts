/**
 * The command an approval asks to run, whole, so the card can show exactly
 * what Approve runs. Pure; the card wraps and clamps it.
 */

/** Undo the JSON string escapes in a value read from cut-off JSON. */
function unescapeJsonString(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string
  } catch {
    return raw
  }
}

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
    // The adapter cuts long details, so the JSON may not close. Read the command string alone.
    const match = /"command":\s*"((?:[^"\\]|\\.)*)"/.exec(detail)
    return match?.[1] ? unescapeJsonString(match[1]) : null
  }
}
