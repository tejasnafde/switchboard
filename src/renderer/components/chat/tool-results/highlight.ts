/**
 * A small line tokenizer for file excerpts: keywords, strings, comments and
 * numbers, enough to make code scannable. Returns text spans; the view turns
 * them into React nodes, so nothing is ever parsed as HTML.
 */

export type HighlightLanguage = 'ts' | 'py' | 'go' | 'rs' | 'kt' | 'java' | 'sh' | 'json' | 'css'

export interface HighlightToken {
  text: string
  kind?: 'keyword' | 'string' | 'comment' | 'number'
}

const EXTENSIONS: Record<string, HighlightLanguage> = {
  ts: 'ts',
  tsx: 'ts',
  mts: 'ts',
  cts: 'ts',
  js: 'ts',
  jsx: 'ts',
  mjs: 'ts',
  cjs: 'ts',
  py: 'py',
  pyi: 'py',
  go: 'go',
  rs: 'rs',
  kt: 'kt',
  kts: 'kt',
  java: 'java',
  sh: 'sh',
  bash: 'sh',
  zsh: 'sh',
  json: 'json',
  jsonc: 'json',
  css: 'css',
  scss: 'css',
  less: 'css',
}

/** Fence info words that name a language rather than an extension. */
const ALIASES: Record<string, HighlightLanguage> = {
  typescript: 'ts',
  javascript: 'ts',
  python: 'py',
  golang: 'go',
  rust: 'rs',
  kotlin: 'kt',
  shell: 'sh',
  console: 'sh',
}

export function languageOfPath(path: string | undefined): HighlightLanguage | null {
  const ext = /\.([A-Za-z0-9]+)$/.exec(path ?? '')?.[1]?.toLowerCase()
  return (ext && EXTENSIONS[ext]) || null
}

/** A fence language (`ts`, `python`) to a tokenizer language. */
export function languageOfName(name: string | undefined): HighlightLanguage | null {
  const lower = (name ?? '').toLowerCase()
  return EXTENSIONS[lower] ?? ALIASES[lower] ?? null
}

const words = (list: string) => new Set(list.split(' '))

const KEYWORDS: Record<HighlightLanguage, Set<string>> = {
  ts: words(
    'abstract as async await break case catch class const continue debugger default delete do else enum export extends false finally for from function get if implements import in instanceof interface let new null of private protected public readonly return set static super switch this throw true try type typeof undefined var void while yield satisfies declare keyof',
  ),
  py: words(
    'and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return self True try while with yield',
  ),
  go: words(
    'break case chan const continue default defer else fallthrough for func go goto if import interface map nil package range return select struct switch type var true false',
  ),
  rs: words(
    'as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while',
  ),
  kt: words(
    'as break class continue do else false for fun if in interface is null object package return super this throw true try typealias val var when while import private public internal protected override suspend data sealed companion lateinit',
  ),
  java: words(
    'abstract boolean break byte case catch char class const continue default do double else enum extends final finally float for if implements import instanceof int interface long new null package private protected public return short static super switch this throw throws true false try void volatile while var',
  ),
  sh: words(
    'if then else elif fi for while until do done case esac function in return local export echo exit set unset',
  ),
  json: words('true false null'),
  css: words('important'),
}

const HASH_COMMENT = new Set<HighlightLanguage>(['py', 'sh'])
const SLASH_COMMENT = new Set<HighlightLanguage>(['ts', 'go', 'rs', 'kt', 'java', 'json', 'css'])
const BLOCK_COMMENT = SLASH_COMMENT

const NUMBER = /^(?:0x[\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)/
const WORD = /^[A-Za-z_$][\w$]*/

function push(tokens: HighlightToken[], text: string, kind?: HighlightToken['kind']): void {
  if (text.length === 0) return
  const last = tokens[tokens.length - 1]
  if (last && last.kind === kind) {
    last.text += text
    return
  }
  tokens.push(kind ? { text, kind } : { text })
}

/** Tokens per line. A block comment open at a line's end carries to the next. */
export function highlightLines(lines: string[], lang: HighlightLanguage | null): HighlightToken[][] {
  if (!lang) return lines.map((line) => (line.length > 0 ? [{ text: line }] : []))
  const keywords = KEYWORDS[lang]
  let inBlock = false
  return lines.map((line) => {
    const tokens: HighlightToken[] = []
    let i = 0
    if (inBlock) {
      const end = line.indexOf('*/')
      if (end < 0) {
        push(tokens, line, 'comment')
        return tokens
      }
      push(tokens, line.slice(0, end + 2), 'comment')
      i = end + 2
      inBlock = false
    }
    let plain = ''
    const flush = () => {
      push(tokens, plain)
      plain = ''
    }
    while (i < line.length) {
      const rest = line.slice(i)
      const ch = line[i]
      if ((SLASH_COMMENT.has(lang) && rest.startsWith('//')) || (HASH_COMMENT.has(lang) && ch === '#')) {
        flush()
        push(tokens, rest, 'comment')
        break
      }
      if (BLOCK_COMMENT.has(lang) && rest.startsWith('/*')) {
        flush()
        const end = line.indexOf('*/', i + 2)
        if (end < 0) {
          push(tokens, rest, 'comment')
          inBlock = true
          break
        }
        push(tokens, line.slice(i, end + 2), 'comment')
        i = end + 2
        continue
      }
      if (ch === '"' || ch === "'" || (ch === '`' && lang === 'ts')) {
        flush()
        let j = i + 1
        while (j < line.length && line[j] !== ch) j += line[j] === '\\' ? 2 : 1
        push(tokens, line.slice(i, Math.min(j + 1, line.length)), 'string')
        i = j + 1
        continue
      }
      const word = WORD.exec(rest)?.[0]
      if (word) {
        if (keywords.has(word)) {
          flush()
          push(tokens, word, 'keyword')
        } else plain += word
        i += word.length
        continue
      }
      const prev = line[i - 1]
      const number = prev === undefined || !/[\w$.]/.test(prev) ? NUMBER.exec(rest)?.[0] : undefined
      if (number) {
        flush()
        push(tokens, number, 'number')
        i += number.length
        continue
      }
      plain += ch
      i++
    }
    flush()
    return tokens
  })
}
