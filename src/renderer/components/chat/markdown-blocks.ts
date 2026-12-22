import type { CopyTableSource } from './table-copy'

export interface CachedMarkdownDoc {
  html: string
  tables: CopyTableSource[]
  codeBlockCount: number
}

const MAX_CACHE_ENTRIES = 400
const MAX_CACHE_CHARS = 6_000_000

const cache = new Map<string, CachedMarkdownDoc>()
let cachedChars = 0

function cacheKey(markdown: string, fileLinks: boolean, codeBlockOffset: number, tableOffset: number): string {
  return `${fileLinks ? 1 : 0}:${codeBlockOffset}:${tableOffset}\0${markdown}`
}

export function getCachedMarkdown(
  markdown: string,
  fileLinks: boolean,
  codeBlockOffset = 0,
  tableOffset = 0,
): CachedMarkdownDoc | undefined {
  const key = cacheKey(markdown, fileLinks, codeBlockOffset, tableOffset)
  const hit = cache.get(key)
  if (!hit) return undefined
  cache.delete(key)
  cache.set(key, hit)
  return hit
}

export function setCachedMarkdown(
  markdown: string,
  fileLinks: boolean,
  doc: CachedMarkdownDoc,
  codeBlockOffset = 0,
  tableOffset = 0,
): void {
  const cost = doc.html.length + markdown.length
  if (cost > MAX_CACHE_CHARS / 2) return
  const key = cacheKey(markdown, fileLinks, codeBlockOffset, tableOffset)
  const prev = cache.get(key)
  if (prev) {
    cachedChars -= prev.html.length + markdown.length
    cache.delete(key)
  }
  cache.set(key, doc)
  cachedChars += cost
  while (cache.size > MAX_CACHE_ENTRIES || cachedChars > MAX_CACHE_CHARS) {
    const oldest = cache.entries().next().value as [string, CachedMarkdownDoc] | undefined
    if (!oldest) break
    const [oldKey, oldVal] = oldest
    cache.delete(oldKey)
    cachedChars -= oldVal.html.length + oldKey.length
  }
}

export function clearMarkdownCache(): void {
  cache.clear()
  cachedChars = 0
}

export interface StreamingMarkdownSplit {
  /** Completed top-level blocks that will not change as more text appends. */
  stableBlocks: string[]
  /** The active trailing block still being written. */
  tail: string
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/
const LIST_ITEM_RE = /^ {0,3}(?:[-+*]|\d+[.)])\s/
const BLOCK_START_RE = /^ {0,3}(?:#{1,6}\s|`{3,}|~{3,}|\||>|(?:[-*_]){3,}\s*$)/

function isClosingFenceLine(line: string, fenceChar: string, fenceLen: number): boolean {
  const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
  if (!m) return false
  const marker = m[1]
  return marker[0] === fenceChar && marker.length >= fenceLen
}

/**
 * Splits a streaming markdown string into immutable completed top-level blocks
 * and a small active tail block. Only splits at boundaries where appended text
 * cannot retroactively change earlier blocks:
 *   1. Immediately after a closed top-level fenced code block.
 *   2. At a blank line outside fences, unless the preceding block is a list
 *      that could continue as a loose list (unless the next line starts an
 *      unambiguous non-list block like a heading, fence, table or quote).
 */
export function splitStreamingMarkdown(markdown: string): StreamingMarkdownSplit {
  if (markdown.length < 256) return { stableBlocks: [], tail: markdown }

  const lines = markdown.split('\n')
  const stableBlocks: string[] = []
  let blockStart = 0
  let fenceChar: string | null = null
  let fenceLen = 0
  let blockIsList = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]

    if (fenceChar !== null) {
      if (isClosingFenceLine(line, fenceChar, fenceLen)) {
        fenceChar = null
        fenceLen = 0
        // Only freeze a closed fence once at least one newline follows it so
        // trailing characters on the closing line have finished streaming.
        if (i + 1 < lines.length) {
          const text = lines.slice(blockStart, i + 1).join('\n')
          if (text.trim().length > 0) stableBlocks.push(text)
          blockStart = i + 1
          blockIsList = false
        }
      }
      continue
    }

    const openMatch = FENCE_OPEN_RE.exec(line)
    if (openMatch) {
      // Flush any preceding non-empty prose before starting a fenced code block
      // so the prose freezes cleanly on its own.
      if (i > blockStart) {
        const preceding = lines.slice(blockStart, i).join('\n')
        if (preceding.trim().length > 0) {
          stableBlocks.push(preceding)
          blockStart = i
        }
      }
      fenceChar = openMatch[1][0]
      fenceLen = openMatch[1].length
      blockIsList = false
      continue
    }

    if (i === blockStart || lines.slice(blockStart, i).every((l) => l.trim().length === 0)) {
      if (LIST_ITEM_RE.test(line)) blockIsList = true
    }

    // Blank line outside a fence: check whether the next non-blank line exists
    // and safely terminates the current block.
    if (line.trim().length === 0 && i > blockStart) {
      let nextNonEmpty = i + 1
      while (nextNonEmpty < lines.length && lines[nextNonEmpty].trim().length === 0) nextNonEmpty++
      if (nextNonEmpty < lines.length) {
        const nextLine = lines[nextNonEmpty]
        const safeBreak = !blockIsList || BLOCK_START_RE.test(nextLine)
        if (safeBreak) {
          const text = lines.slice(blockStart, i).join('\n')
          if (text.trim().length > 0) stableBlocks.push(text)
          blockStart = nextNonEmpty
          blockIsList = LIST_ITEM_RE.test(nextLine)
          i = nextNonEmpty - 1
        }
      }
    }
  }

  if (stableBlocks.length === 0) return { stableBlocks, tail: markdown }
  return {
    stableBlocks,
    tail: lines.slice(blockStart).join('\n'),
  }
}
