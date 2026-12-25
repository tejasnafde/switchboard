/**
 * Find in chat (Cmd+F): which match the cursor starts on and steps to, and
 * where the query sits in a rendered message. `textMatchesSearch` decides which
 * messages match.
 */
import { foldForSearch, messageSearchTerms } from '@shared/message-search'

/** What the message list paints. Ids are message ids. */
export interface ChatFind {
  query: string
  matches: ReadonlySet<string>
  current: string | null
}

/** The first match at or after message `from`, else the last one, as a browser starts. */
export function startMatch(order: readonly string[], matches: readonly string[], from: string | null): string | null {
  const last = matches.at(-1) ?? null
  const start = from === null ? -1 : order.indexOf(from)
  if (start < 0) return last
  const wanted = new Set(matches)
  for (let i = start; i < order.length; i++) if (wanted.has(order[i])) return order[i]
  return last
}

/** The match after or before `current`, around the ends. */
export function stepMatch(matches: readonly string[], current: string, direction: 1 | -1): string | null {
  const at = matches.indexOf(current)
  if (at < 0) return null
  return matches[(at + direction + matches.length) % matches.length]
}

/** Text folded as the search folds it, with where each folded character starts in the original. */
function foldWithOffsets(text: string): { folded: string; offsets: number[] | null } {
  if (/^[\0-\x7f]*$/.test(text)) return { folded: text.toLowerCase(), offsets: null }
  let folded = ''
  const offsets: number[] = []
  let at = 0
  for (const char of text) {
    const part = foldForSearch(char)
    for (let i = 0; i < part.length; i++) offsets.push(at)
    folded += part
    at += char.length
  }
  offsets.push(text.length)
  return { folded, offsets }
}

/** Where `needle` occurs in `text`, as [start, end) offsets, ignoring case and accents. */
export function occurrences(text: string, needle: string): Array<[number, number]> {
  const wanted = foldForSearch(needle)
  if (!wanted) return []
  const { folded, offsets } = foldWithOffsets(text)
  const found: Array<[number, number]> = []
  for (let at = folded.indexOf(wanted); at >= 0; at = folded.indexOf(wanted, at + wanted.length)) {
    const end = at + wanted.length
    found.push(offsets ? [offsets[at], offsets[end]] : [at, end])
  }
  return found
}

/** Text in a message row that is not the message. */
const NOT_MESSAGE_TEXT = 'script, style, svg, .message-actions, .sb-math .katex'

/**
 * Every place the query shows in a message row. A message can match on its
 * words alone, so when the query as typed is nowhere, each word's places count.
 * A hit in the LaTeX of a drawn formula is the whole formula.
 */
export function findRanges(row: Element, query: string): Range[] {
  const typed = query.trim()
  if (!typed) return []
  const texts: Text[] = []
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    const text = walker.currentNode as Text
    if (!text.parentElement?.closest(NOT_MESSAGE_TEXT)) texts.push(text)
  }
  const rangesOf = (needle: string) =>
    texts.flatMap((text) =>
      occurrences(text.data, needle).map(([start, end]) => {
        const range = document.createRange()
        const formula = text.parentElement?.closest('.sb-math-source')?.nextElementSibling
        if (formula) {
          range.selectNodeContents(formula)
          return range
        }
        range.setStart(text, start)
        range.setEnd(text, end)
        return range
      }),
    )
  const whole = rangesOf(typed)
  return whole.length > 0 ? whole : messageSearchTerms(typed).flatMap(rangesOf)
}
