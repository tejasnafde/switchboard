/**
 * When a paste in the composer becomes a "Pasted text" chip, and what that
 * chip reads. Pure, so the composer, the sent bubble and the tests share it.
 *
 * On the wire a paste chip is a `terminal` pill labelled `Pasted text (N lines)`
 * whose content is the pasted text exactly; `pillChipKind` reads that label as
 * the visual kind `paste`. Builds and phones that do not know it show a plain
 * terminal pill with the same label.
 */
import type { UserMessagePillKind } from '@shared/provider-events'
import { parseBodyToSegments } from './chat-input-body'
import { isErrorLine, pillChipKind, pillContentInMessage } from './pill-chip-model'

/** A paste with more lines than this becomes a chip. */
export const PASTE_COLLAPSE_LINES = 30
/** A paste with more characters than this becomes a chip. */
export const PASTE_COLLAPSE_CHARS = 2000

/** Lines in a paste; one trailing newline does not start a line. */
export function pasteLineCount(text: string): number {
  return text.replace(/\r?\n$/, '').split('\n').length
}

export function shouldCollapsePaste(text: string): boolean {
  if (!text.trim() || text.includes('[[pill:')) return false
  return text.length > PASTE_COLLAPSE_CHARS || pasteLineCount(text) > PASTE_COLLAPSE_LINES
}

export function pasteLabel(text: string): string {
  const n = pasteLineCount(text)
  return `Pasted text (${n} ${n === 1 ? 'line' : 'lines'})`
}

const ERROR_SHAPE = /^\s*(\w+(Error|Exception)|Traceback|panic:|error\[|E\d{4}|FAIL\b)/
/** Blank lines and rules (`----`, `====`, a code fence, box drawing). */
const RULE_LINE = /^[\s\p{P}\p{S}]*$/u

/** The line the chip shows: the first error line, else the first line with words in it. */
export function pasteFirstLine(text: string): string {
  const lines = text.split('\n').filter((line) => !RULE_LINE.test(line))
  const error = lines.find((line) => isErrorLine(line) || ERROR_SHAPE.test(line))
  return (error ?? lines[0] ?? '').trim()
}

type MetaById = Record<string, { label: string; kind: UserMessagePillKind } | undefined>

/**
 * The text a sent paste chip expanded to. A paste has no marker in the message,
 * so the display body is lined up against the message text from both ends:
 * each text run and each other pill's found block must sit exactly at the
 * cursor, and what is left between them is the paste. Null when anything does
 * not line up, or when another pill of unknown width (another paste, or a pill
 * whose block is not found) sits on the same side.
 */
export function pasteContentInMessage(
  body: string,
  pillsMeta: MetaById,
  pillId: string,
  messageText: string,
): string | null {
  const segments = parseBodyToSegments(body)
  const target = segments.findIndex((seg) => seg.type === 'pill' && seg.id === pillId)
  if (target === -1) return null
  const width = (index: number): string | null => {
    const seg = segments[index]
    if (seg.type === 'text') return seg.text
    const meta = pillsMeta[seg.id]
    if (!meta || pillChipKind(meta.kind, meta.label) === 'paste') return null
    return pillContentInMessage(meta.kind, meta.label, messageText)
  }
  let start = 0
  for (let i = 0; i < target; i++) {
    const part = width(i)
    if (part === null || !messageText.startsWith(part, start)) return null
    start += part.length
  }
  let end = messageText.length
  for (let i = segments.length - 1; i > target; i--) {
    const part = width(i)
    if (part === null || end - part.length < start || !messageText.slice(0, end).endsWith(part)) return null
    end -= part.length
  }
  return messageText.slice(start, end)
}
