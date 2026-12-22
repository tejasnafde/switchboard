/** Room for a long command; Android draws all of it above the buttons. */
const MAX_DETAIL_LENGTH = 4_000

/** What an approval card shows of a tool's input: all of it, or a cut that says so. */
export function approvalDetail(input: unknown): string {
  const text = typeof input === 'string' ? input : (JSON.stringify(input, null, 2) ?? String(input))
  if (text.length <= MAX_DETAIL_LENGTH) return text
  return `${text.slice(0, MAX_DETAIL_LENGTH)}\n[${text.length - MAX_DETAIL_LENGTH} more characters are not shown here]`
}
