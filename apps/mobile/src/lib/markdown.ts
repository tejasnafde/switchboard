/**
 * Markdown parser for the chat feed: a flat block list that React Native renders
 * with plain Text/View. Not full CommonMark and no dependency - the input is
 * agent chat output. Anything unrecognised falls through as text.
 */
import { localFileLinkPath } from '@shared/local-file-link'
import { replyImageName } from '@shared/reply-images'
import { mathToText, matchBlockMath, matchInlineMath } from '@shared/math-text'

export type Inline =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'strong'; children: Inline[] }
  | { kind: 'em'; children: Inline[] }
  | { kind: 'strike'; children: Inline[] }
  /** `image` marks `![name](href)`: a picture where a block can hold one, else a link. */
  | { kind: 'link'; href: string; children: Inline[]; image?: true }

export type Block =
  | { kind: 'paragraph'; inlines: Inline[] }
  | { kind: 'heading'; level: number; inlines: Inline[] }
  | { kind: 'code'; lang: string | null; text: string }
  | { kind: 'listItem'; ordered: boolean; marker: string; depth: number; inlines: Inline[] }
  | { kind: 'quote'; inlines: Inline[] }
  | { kind: 'rule' }
  /** A picture file on the computer. */
  | { kind: 'image'; name: string; path: string }
  /** GFM table; `align` is null where the delimiter row said nothing. `source` is the table as written. */
  | {
      kind: 'table'
      header: Inline[][]
      rows: Inline[][][]
      align: Array<'left' | 'center' | 'right' | null>
      source: string
    }

// ── inline ──────────────────────────────────────────────────────────────────

/** Precedence order. Code spans first, so `**` inside backticks stays literal. */
const INLINE_PATTERNS: Array<{
  re: RegExp
  build: (m: RegExpExecArray, recurse: (s: string, math?: boolean) => Inline[]) => Inline
}> = [
  { re: /^`+([^`]+?)`+/, build: (m) => ({ kind: 'code', text: m[1] }) },
  {
    re: /^!\[([^\]]*)\]\((?:<([^>\n]+)>|((?:[^()\s]|\([^()\s]*\))+))[^)]*\)/,
    build: (m) => {
      const href = m[2] ?? m[3]
      return { kind: 'link', href, children: [{ kind: 'text', text: replyImageName(m[1], href) }], image: true }
    },
  },
  {
    re: /^\[([^\]]*)\]\(([^)\s]+)[^)]*\)/,
    build: (m, recurse) => ({ kind: 'link', href: m[2], children: recurse(m[1], false) }),
  },
  // CommonMark's flanking rule: emphasis must begin and end on a non-space
  // char, or `2 * 3 * 4` parses as italics and the asterisks vanish.
  {
    re: /^\*\*\*(\S|\S[^*]*?\S)\*\*\*/,
    build: (m, r) => ({ kind: 'strong', children: [{ kind: 'em', children: r(m[1]) }] }),
  },
  { re: /^\*\*(\S|\S[\s\S]*?\S)\*\*/, build: (m, r) => ({ kind: 'strong', children: r(m[1]) }) },
  { re: /^__(\S|\S[\s\S]*?\S)__/, build: (m, r) => ({ kind: 'strong', children: r(m[1]) }) },
  { re: /^~~(\S|\S[\s\S]*?\S)~~/, build: (m, r) => ({ kind: 'strike', children: r(m[1]) }) },
  { re: /^\*(\S|\S[^*\n]*?\S)\*/, build: (m, r) => ({ kind: 'em', children: r(m[1]) }) },
  // Underscore emphasis only at a word boundary, or snake_case_names break up.
  { re: /^_(\S|\S[^_\n]*?\S)_(?![A-Za-z0-9])/, build: (m, r) => ({ kind: 'em', children: r(m[1]) }) },
  {
    re: /^(https?:\/\/[^\s<>()]+)/,
    build: (m) => ({ kind: 'link', href: m[1], children: [{ kind: 'text', text: m[1] }] }),
  },
]

/** Merge adjacent text runs so the renderer emits fewer nodes. */
function coalesce(inlines: Inline[]): Inline[] {
  const out: Inline[] = []
  for (const node of inlines) {
    const prev = out[out.length - 1]
    if (node.kind === 'text' && prev?.kind === 'text') {
      out[out.length - 1] = { kind: 'text', text: prev.text + node.text }
      continue
    }
    out.push(node)
  }
  return out
}

export function parseInline(src: string, depth = 0, math = true): Inline[] {
  if (src.length === 0) return []
  // Emphasis can nest; a hard cap keeps a pathological input from recursing far.
  if (depth > 4) return [{ kind: 'text', text: src }]

  const out: Inline[] = []
  let rest = src
  let guard = 0

  while (rest.length > 0 && guard++ < 5000) {
    let matched = false
    for (const { re, build } of INLINE_PATTERNS) {
      const m = re.exec(rest)
      if (m === null) continue
      out.push(build(m, (s, inner = math) => parseInline(s, depth + 1, inner)))
      rest = rest.slice(m[0].length)
      matched = true
      break
    }
    if (matched) continue
    const formula = math && matchInlineMath(rest, src[src.length - rest.length - 1])
    if (formula) {
      out.push({ kind: 'text', text: mathToText(formula) })
      rest = rest.slice(formula.raw.length)
      continue
    }
    // No match here: take one char as text. Slower than seeking, but never loops.
    out.push({ kind: 'text', text: rest[0] })
    rest = rest.slice(1)
  }

  return coalesce(out)
}

/** `block` with its inlines, and each picture among them as its own block, in the order written. */
function withImages(block: Extract<Block, { kind: 'paragraph' | 'listItem' }>): Block[] {
  if (!block.inlines.some((node) => node.kind === 'link' && node.image)) return [block]
  const out: Block[] = []
  let run: Inline[] = []
  let shell = block
  const flush = (): void => {
    // The line break between a picture and its text is not a line of its own.
    const [first, last] = [run[0], run[run.length - 1]]
    if (first?.kind === 'text' && out.length > 0) first.text = first.text.trimStart()
    if (last?.kind === 'text') last.text = last.text.trimEnd()
    const marker = block.kind === 'listItem' && out.length === 0
    if (marker || run.some((node) => node.kind !== 'text' || node.text.trim() !== '')) {
      out.push({ ...shell, inlines: run })
      // Only the first run keeps a list item's marker.
      shell = { kind: 'paragraph', inlines: [] }
    }
    run = []
  }
  for (const node of block.inlines) {
    const path = node.kind === 'link' && node.image ? localFileLinkPath(node.href) : null
    if (node.kind !== 'link' || !path) {
      run.push(node)
      continue
    }
    flush()
    const alt = node.children[0]
    out.push({ kind: 'image', name: alt?.kind === 'text' ? alt.text : path, path })
  }
  flush()
  return out
}

// ── blocks ──────────────────────────────────────────────────────────────────

const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_+-]*)\s*$/
const HEADING = /^\s{0,3}(#{1,6})\s+(.*)$/
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/
const BULLET = /^(\s*)[-*+]\s+(.*)$/
const ORDERED = /^(\s*)(\d{1,9})[.)]\s+(.*)$/
const QUOTE = /^\s{0,3}>\s?(.*)$/

/** Every cell is dashes with optional leading/trailing colon. */
function isDelimiterRow(line: string): boolean {
  return splitRow(line).every((c) => /^:?-+:?$/.test(c))
}

/** Does this line open a different block? Then it cannot be a table row. */
function startsBlock(line: string): boolean {
  return HEADING.test(line) || QUOTE.test(line) || BULLET.test(line) || ORDERED.test(line) || RULE.test(line)
}

/** Split a table row. Edge pipes are optional in GFM; `\|` is not a separator. */
function splitRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  const cells: string[] = []
  let current = ''
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|'
      i++
      continue
    }
    if (ch === '|') {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  cells.push(current.trim())
  return cells
}

export function parseMarkdown(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, '\n').split('\n')
  const blocks: Block[] = []
  let para: string[] = []

  const flushParagraph = (): void => {
    if (para.length === 0) return
    blocks.push(...withImages({ kind: 'paragraph', inlines: parseInline(para.join('\n').trim()) }))
    para = []
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]

    const fence = FENCE.exec(line)
    if (fence !== null) {
      flushParagraph()
      const marker = fence[1][0]
      const body: string[] = []
      i++
      // An unterminated fence runs to the end - normal while streaming.
      for (; i < lines.length; i++) {
        const close = FENCE.exec(lines[i])
        if (close !== null && close[1][0] === marker) break
        body.push(lines[i])
      }
      blocks.push({ kind: 'code', lang: fence[2] === '' ? null : fence[2], text: body.join('\n') })
      continue
    }

    if (line.trim() === '') {
      flushParagraph()
      continue
    }

    if (/^\s*(?:\$\$|\\\[)/.test(line)) {
      const formula = matchBlockMath(lines.slice(i).join('\n').trimStart())
      if (formula) {
        flushParagraph()
        blocks.push({ kind: 'paragraph', inlines: [{ kind: 'text', text: mathToText(formula) }] })
        i += formula.raw.replace(/\n$/, '').split('\n').length - 1
        continue
      }
    }

    // Before RULE: `|---|---|` matches a horizontal rule too. The delimiter
    // must itself contain a pipe and have the header's cell count, or a bare
    // `---` under any line with a pipe in it fabricates a table.
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      lines[i + 1].includes('|') &&
      isDelimiterRow(lines[i + 1]) &&
      splitRow(lines[i + 1]).length === splitRow(line).length
    ) {
      flushParagraph()
      const align = splitRow(lines[i + 1]).map((c) => {
        const left = c.startsWith(':')
        const right = c.endsWith(':')
        if (left && right) return 'center' as const
        if (right) return 'right' as const
        if (left) return 'left' as const
        return null
      })
      const header = splitRow(line).map((c) => parseInline(c))
      const rows: Inline[][][] = []
      const first = i
      i += 2
      for (; i < lines.length; i++) {
        const row = lines[i]
        // A pipe alone is not enough: a list item or heading that happens to
        // contain one would be eaten as a row.
        if (row.trim() === '' || !row.includes('|') || startsBlock(row)) break
        rows.push(splitRow(row).map((c) => parseInline(c)))
      }
      const source = lines.slice(first, i).join('\n')
      i-- // the loop's own i++ consumes the terminator
      blocks.push({ kind: 'table', header, rows, align, source })
      continue
    }

    if (RULE.test(line)) {
      flushParagraph()
      blocks.push({ kind: 'rule' })
      continue
    }

    const heading = HEADING.exec(line)
    if (heading !== null) {
      flushParagraph()
      blocks.push({ kind: 'heading', level: heading[1].length, inlines: parseInline(heading[2].trim()) })
      continue
    }

    const quote = QUOTE.exec(line)
    if (quote !== null) {
      flushParagraph()
      // Fold consecutive quote lines into one block.
      const parts = [quote[1]]
      while (i + 1 < lines.length) {
        const next = QUOTE.exec(lines[i + 1])
        if (next === null) break
        parts.push(next[1])
        i++
      }
      blocks.push({ kind: 'quote', inlines: parseInline(parts.join('\n').trim()) })
      continue
    }

    const ordered = ORDERED.exec(line)
    if (ordered !== null) {
      flushParagraph()
      blocks.push(
        ...withImages({
          kind: 'listItem',
          ordered: true,
          marker: `${ordered[2]}.`,
          depth: Math.floor(ordered[1].length / 2),
          inlines: parseInline(ordered[3]),
        }),
      )
      continue
    }

    const bullet = BULLET.exec(line)
    if (bullet !== null) {
      flushParagraph()
      blocks.push(
        ...withImages({
          kind: 'listItem',
          ordered: false,
          marker: '•',
          depth: Math.floor(bullet[1].length / 2),
          inlines: parseInline(bullet[2]),
        }),
      )
      continue
    }

    para.push(line)
  }

  flushParagraph()
  return blocks
}
