/**
 * `marked` extensions that draw LaTeX math with KaTeX. KaTeX, its CSS and its
 * fonts load with the first message that holds math; until then, and for LaTeX
 * it cannot draw, the source shows.
 *
 * The source is untrusted message text: `trust` is off, sizes and macro
 * expansion are limited, and `.sb-math` clips what a negative space moves out.
 */
import type katex from 'katex'
import type { TokenizerAndRendererExtension, Tokens } from 'marked'
import { matchBlockMath, matchInlineMath, type MathMatch } from '@shared/math-text'
import { createRendererLogger } from '../../logger'
import { escapeHtml } from './file-mention'

const log = createRendererLogger('chat:math')

type MathToken = Tokens.Generic & { math: MathMatch }

/** KaTeX paints a command it refuses in this colour; no one sees it, the source shows instead. */
const REFUSED = '#0bad0b'

let engine: typeof katex | null = null
let loading: Promise<void> | null = null
const listeners = new Set<() => void>()

export const isMathReady = (): boolean => engine !== null

export function subscribeMathReady(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function loadMath(): Promise<void> {
  loading ??= (async () => {
    try {
      const [{ default: loaded }] = await Promise.all([import('katex'), import('katex/dist/katex.min.css')])
      // The two fonts nearly every formula uses, so the first drawing has its final size.
      await Promise.allSettled(['1em KaTeX_Main', 'italic 1em KaTeX_Math'].map((font) => document.fonts?.load(font)))
      engine = loaded
      for (const listener of listeners) listener()
    } catch (error) {
      loading = null
      log.warn('math could not load, its source stays', error)
    }
  })()
  return loading
}

function draw({ tex, display }: MathMatch): string | null {
  if (!engine) return null
  try {
    const html = engine.renderToString(tex, {
      displayMode: display,
      output: 'html',
      trust: false,
      strict: false,
      // Thrown and caught here: with `false` KaTeX writes the error in the message.
      throwOnError: true,
      errorColor: REFUSED,
      maxExpand: 500,
      maxSize: 20,
    })
    return html.includes(REFUSED) ? null : html
  } catch (error) {
    log.debug('LaTeX left as its source', error)
    return null
  }
}

export function renderMath(math: MathMatch): string {
  const html = draw(math)
  const source = escapeHtml(math.raw.trim())
  if (!html) return source
  const className = math.display ? 'sb-math sb-math-display' : 'sb-math'
  // The hidden source is what a copy, a quote and Find in chat read.
  return `<span class="${className}" role="math" aria-label="${escapeHtml(math.tex)}"><span class="sb-math-source">${source}</span>${html}</span>`
}

const inlineMath: TokenizerAndRendererExtension = {
  name: 'inlineMath',
  level: 'inline',
  start(src) {
    const index = src.search(/\$|\\\(/)
    return index < 0 ? undefined : index
  },
  tokenizer(src, tokens) {
    if (this.lexer.state.inLink) return undefined
    const math = matchInlineMath(src, tokens.at(-1)?.raw.at(-1))
    return math ? { type: 'inlineMath', raw: math.raw, math } : undefined
  },
  renderer: (token) => renderMath((token as MathToken).math),
}

const blockMath: TokenizerAndRendererExtension = {
  name: 'blockMath',
  level: 'block',
  start(src) {
    const index = src.search(/\n {0,3}(?:\$\$|\\\[)/)
    return index < 0 ? undefined : index + 1
  },
  tokenizer(src) {
    const math = matchBlockMath(src)
    return math ? { type: 'blockMath', raw: math.raw, math } : undefined
  },
  renderer: (token) => `<p class="sb-math-block">${renderMath((token as MathToken).math)}</p>\n`,
}

export const mathExtensions = [blockMath, inlineMath]

export const isMathToken = (token: { type: string }): boolean =>
  token.type === 'inlineMath' || token.type === 'blockMath'

/** A line that opens block math. */
export const MATH_BLOCK_OPENER = /(?:^|\n) {0,3}(?:\$\$|\\\[)/
