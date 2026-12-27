import { Lexer, Marked } from 'marked'
import { codexDirectiveExtensions } from './codex-directive-markdown'
import { isMathToken, MATH_BLOCK_OPENER, mathExtensions } from './math-markdown'
import type { CopyTableSource } from './table-copy'

/** The chat's markdown parser, shared by the renderer and the streaming split. */
export const chatMarked = new Marked({
  extensions: [...codexDirectiveExtensions, ...mathExtensions],
  tokenizer: {
    // A lone `=` line inside `$$` would make the lines above it a heading.
    lheading(src) {
      const heading = this.rules.block.lheading.exec(src)
      return heading && MATH_BLOCK_OPENER.test(heading[0]) ? undefined : false
    },
  },
})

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
  const key = cacheKey(markdown, fileLinks, codeBlockOffset, tableOffset)
  const cost = doc.html.length + key.length
  if (cost > MAX_CACHE_CHARS / 2) return
  const prev = cache.get(key)
  if (prev) {
    cachedChars -= prev.html.length + key.length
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

/**
 * Splits a streaming reply into its completed top-level blocks and the block
 * still being written, on the parser's own block boundaries, so a list, a
 * fence inside a list item or a lazy quote is never cut in two. A reply with a
 * link reference definition stays whole: a definition reaches every block.
 * Block math that is not closed yet is all tail: its lines can read as a list.
 */
export function splitStreamingMarkdown(markdown: string): StreamingMarkdownSplit {
  const whole = { stableBlocks: [], tail: markdown }
  if (markdown.length < 256) return whole
  // Block structure only: the inline text is parsed when a block is rendered.
  const lexer = new Lexer(chatMarked.defaults)
  const blocks: string[] = []
  let openMath = -1
  for (const token of lexer.blockTokens(markdown.replace(/\r\n?/g, '\n'), [])) {
    if (token.type === 'space' && blocks.length > 0) blocks[blocks.length - 1] += token.raw
    else {
      if (token.type === 'paragraph' && MATH_BLOCK_OPENER.test(token.raw)) openMath = blocks.length
      blocks.push(token.raw)
    }
  }
  if (blocks.length < 2 || Object.keys(lexer.tokens.links).length > 0) return whole
  let tailStart = blocks.length - 1
  // Math holds no blank line: an opener before one was never math.
  if (openMath >= 0 && !/\n[ \t]*\n/.test(blocks.slice(openMath).join(''))) tailStart = openMath
  return { stableBlocks: blocks.slice(0, tailStart), tail: blocks.slice(tailStart).join('') }
}
