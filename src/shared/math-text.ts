/**
 * LaTeX math in message text: where it is, and how it reads without a math
 * engine. Desktop draws it with KaTeX, the phones show `mathToText`. Android
 * has a port (`MathText.kt`); both run `tests/fixtures/math-cases.json`.
 *
 * `$` is also a price, a shell variable and a process id, so a doubtful `$`
 * stays text.
 */

export interface MathMatch {
  /** The source with its delimiters. */
  raw: string
  tex: string
  display: boolean
}

const INLINE_DOUBLE = /^\$\$((?:\\[^\n]|[^\\$`\n])+)\$\$(?!\$)/
/** After the closing `$`: no digit, letter or bracket (`$5-$10`, `$HOME/$USER`, `$(a)$(b)`), but `$n$th` is fine. */
const INLINE_SINGLE = /^\$((?:\\[^\n]|[^\\$`\n])+)\$(?:(?=(?:th|st|nd|rd)\b)|(?![\w$({]))/
const INLINE_PAREN = /^\\\(((?:\\(?![()])[^\n]|[^\\`\n])+)\\\)/
/** `5 and 10`, `20 (about`: a price and the words after it. */
const PRICE = /^\d[\d.,]*[kKmMbB]?\s+\(?[A-Za-z]{2}/

const BLOCK_DOUBLE = /^ {0,3}\$\$((?:(?!\$\$|```|\n[ \t]*\n)[\s\S])+)\$\$[ \t]*(?:\n|$)/
const BLOCK_BRACKET = /^ {0,3}\\\[((?:(?!\\[[\]]|```|\n[ \t]*\n)[\s\S])+)\\\][ \t]*(?:\n|$)/

/** Math that starts at the first character of `src`. `prev` is the character before it. */
export function matchInlineMath(src: string, prev = ''): MathMatch | null {
  if (prev === '\\') return null
  if (src.startsWith('\\(')) {
    const paren = INLINE_PAREN.exec(src)
    return paren && paren[1].trim() ? { raw: paren[0], tex: paren[1].trim(), display: false } : null
  }
  if (src[0] !== '$' || /[\w$]/.test(prev)) return null
  const display = src[1] === '$'
  const match = (display ? INLINE_DOUBLE : INLINE_SINGLE).exec(src)
  if (!match || match[1] !== match[1].trim() || PRICE.test(match[1])) return null
  return { raw: match[0], tex: match[1], display }
}

/** A `$$...$$` or `\[...\]` block at the start of `src`: whole lines, with no blank line inside. */
export function matchBlockMath(src: string): MathMatch | null {
  const match = BLOCK_DOUBLE.exec(src) ?? BLOCK_BRACKET.exec(src)
  const tex = match?.[1].trim()
  return match && tex ? { raw: match[0], tex, display: true } : null
}

/** Relations and operators, written with a space on each side. */
const SPACED: Record<string, string> = {
  times: '×',
  cdot: '·',
  div: '÷',
  pm: '±',
  mp: '∓',
  le: '≤',
  leq: '≤',
  ge: '≥',
  geq: '≥',
  ne: '≠',
  neq: '≠',
  approx: '≈',
  equiv: '≡',
  sim: '~',
  propto: '∝',
  ll: '≪',
  gg: '≫',
  in: '∈',
  notin: '∉',
  subset: '⊂',
  subseteq: '⊆',
  cup: '∪',
  cap: '∩',
  to: '→',
  rightarrow: '→',
  leftarrow: '←',
  Rightarrow: '⇒',
  implies: '⇒',
  iff: '⇔',
  mapsto: '↦',
  land: '∧',
  lor: '∨',
  mid: '|',
  quad: ' ',
  qquad: ' ',
}

const SYMBOLS: Record<string, string> = {
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  delta: 'δ',
  epsilon: 'ε',
  varepsilon: 'ε',
  zeta: 'ζ',
  eta: 'η',
  theta: 'θ',
  vartheta: 'ϑ',
  iota: 'ι',
  kappa: 'κ',
  lambda: 'λ',
  mu: 'μ',
  nu: 'ν',
  xi: 'ξ',
  pi: 'π',
  rho: 'ρ',
  sigma: 'σ',
  tau: 'τ',
  upsilon: 'υ',
  phi: 'φ',
  varphi: 'φ',
  chi: 'χ',
  psi: 'ψ',
  omega: 'ω',
  Gamma: 'Γ',
  Delta: 'Δ',
  Theta: 'Θ',
  Lambda: 'Λ',
  Xi: 'Ξ',
  Pi: 'Π',
  Sigma: 'Σ',
  Phi: 'Φ',
  Psi: 'Ψ',
  Omega: 'Ω',
  infty: '∞',
  sum: '∑',
  prod: '∏',
  int: '∫',
  partial: '∂',
  nabla: '∇',
  forall: '∀',
  exists: '∃',
  neg: '¬',
  emptyset: '∅',
  ldots: '…',
  cdots: '⋯',
  dots: '…',
  circ: '°',
  prime: '′',
  ell: 'ℓ',
  langle: '⟨',
  rangle: '⟩',
  lfloor: '⌊',
  rfloor: '⌋',
  lceil: '⌈',
  rceil: '⌉',
  vert: '|',
  left: '',
  right: '',
  big: '',
  Big: '',
  displaystyle: '',
  '{': '{',
  '}': '}',
  '%': '%',
  $: '$',
  '&': '&',
  '#': '#',
  _: '_',
  '|': '‖',
  ',': ' ',
  ';': ' ',
  ':': ' ',
  ' ': ' ',
  '!': '',
}

const FUNCTIONS = new Set(['sin', 'cos', 'tan', 'log', 'ln', 'exp', 'lim', 'max', 'min', 'arg', 'det', 'gcd', 'mod'])
const GROUP_STYLES = new Set(['mathrm', 'mathbf', 'mathit', 'mathsf', 'mathcal', 'boldsymbol', 'operatorname'])
const TEXT_STYLES = new Set(['text', 'textbf', 'textit', 'textrm'])
const BLACKBOARD: Record<string, string> = { N: 'ℕ', Z: 'ℤ', Q: 'ℚ', R: 'ℝ', C: 'ℂ', P: 'ℙ' }

const pairs = (from: string, to: string): Map<string, string> => {
  const target = [...to]
  return new Map([...from].map((char, i) => [char, target[i]]))
}
const SUPERSCRIPT = pairs(
  '0123456789+-=()abcdefghijklmnoprstuvwxyzT°′*',
  '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻᵀ°′*',
)
const SUBSCRIPT = pairs('0123456789+-=()aehijklmnoprstuvx', '₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₕᵢⱼₖₗₘₙₒₚᵣₛₜᵤᵥₓ')

const MAX_DEPTH = 20

/** Thrown inside the converter: this source has something it cannot write as text. */
class NotText extends Error {}

class Converter {
  private at = 0
  private depth = 0

  constructor(private readonly tex: string) {}

  /** Everything up to the end, or to the `}` of the group it is in. */
  run(inGroup = false): string {
    if (++this.depth > MAX_DEPTH) throw new NotText()
    let out = ''
    for (;;) {
      const char = this.tex[this.at]
      if (char === undefined || char === '}') {
        if (inGroup !== (char === '}')) throw new NotText()
        this.at++
        this.depth--
        return tidy(out)
      }
      if (char === '^' || char === '_') {
        this.at++
        const argument = this.argument()
        out = out.trimEnd() + script(char, argument.trim()) + (argument.endsWith(' ') ? ' ' : '')
      } else {
        out += this.next()
      }
    }
  }

  /** One character, one command with its arguments, or one group. */
  private next(): string {
    const char = this.tex[this.at++]
    if (char === '{') return this.run(true)
    if (char === '\\') return this.command()
    if (char === '&') throw new NotText()
    return /[\s~]/.test(char) ? ' ' : char
  }

  private skipSpace(): void {
    while (/\s/.test(this.tex[this.at] ?? '')) this.at++
  }

  private argument(): string {
    this.skipSpace()
    if (/^[}^_]?$/.test(this.tex[this.at] ?? '')) throw new NotText()
    return this.next()
  }

  private command(): string {
    const name = /^(?:[A-Za-z]+|[^\n])/.exec(this.tex.slice(this.at, this.at + 40))?.[0]
    if (!name) throw new NotText()
    this.at += name.length
    const spaced = /[A-Za-z]/.test(name) && /\s/.test(this.tex[this.at] ?? '')
    if (spaced) this.skipSpace()
    if (Object.hasOwn(SPACED, name)) return ` ${SPACED[name]} `
    if (Object.hasOwn(SYMBOLS, name)) {
      // `\left.` is an invisible bracket.
      if ((name === 'left' || name === 'right') && this.tex[this.at] === '.') this.at++
      // The space after a command only ends its name, except before an operator: `\alpha + 1`.
      return spaced && !/[A-Za-z\\]/.test(this.tex[this.at] ?? '') ? `${SYMBOLS[name]} ` : SYMBOLS[name]
    }
    if (FUNCTIONS.has(name))
      return /[\w\\]/.test(this.tex[this.at] ?? '') && this.tex[this.at] !== '_' ? `${name} ` : name
    if (GROUP_STYLES.has(name)) return this.argument().trim()
    if (TEXT_STYLES.has(name)) return this.literal()
    if (name === 'mathbb') {
      const letter = this.argument().trim()
      if (Object.hasOwn(BLACKBOARD, letter)) return BLACKBOARD[letter]
    }
    if (name === 'frac' || name === 'dfrac' || name === 'tfrac') {
      return ` ${bracketed(this.argument())}/${bracketed(this.argument())} `
    }
    if (name === 'sqrt' && this.tex[this.at] !== '[') return `√${bracketed(this.argument())}`
    throw new NotText()
  }

  /** The words of `\text{...}`, as written. */
  private literal(): string {
    const group = /^\{([^{}\\$]*)\}/.exec(this.tex.slice(this.at))
    if (!group) throw new NotText()
    this.at += group[0].length
    return group[1]
  }
}

function tidy(text: string): string {
  return text
    .replace(/ +/g, ' ')
    .replace(/([([]) /g, '$1')
    .replace(/ ([)\],])/g, '$1')
}

/** An operand of `/` or `√` with more than one part needs brackets. */
function bracketed(argument: string): string {
  const text = argument.trim()
  return /[\s+\-=/<>]/.test(text) ? `(${text})` : text
}

function script(kind: '^' | '_', text: string): string {
  const table = kind === '^' ? SUPERSCRIPT : SUBSCRIPT
  const chars = [...text.replace(/\s/g, '')]
  if (chars.every((char) => table.has(char))) return chars.map((char) => table.get(char)).join('')
  return chars.length === 1 ? `${kind}${text}` : `${kind}(${text})`
}

/** The formula in plain Unicode, or its source when a part of it has no plain form. */
export function mathToText({ raw, tex }: MathMatch): string {
  try {
    return new Converter(tex).run().trim()
  } catch (error) {
    if (error instanceof NotText) return raw.trim()
    throw error
  }
}
