/**
 * Directives Codex writes into its message text: `:name{key="value" ...}`
 * inline in a sentence, and `::name{key="value"}` alone on a line. They are
 * plain text in an `agentMessage` item, not items of their own. Known ones:
 * `:codex-file-citation{path purpose}` and `::browser-complete{title}`.
 * Never shown raw: the desktop draws chips and activity rows from them, the
 * phones read them through `codexDirectivesToMarkdown`.
 */

export interface CodexDirective {
  name: string
  attrs: Record<string, string>
  block: boolean
}

export const FILE_CITATION_DIRECTIVE = 'codex-file-citation'
export const BROWSER_COMPLETE_DIRECTIVE = 'browser-complete'

const ATTRS = String.raw`(?:\s*[A-Za-z][\w-]*="[^"\n]*")*\s*`
const NAME = String.raw`[a-z][a-z0-9-]*`
const INLINE = new RegExp(String.raw`^:(${NAME})\{(${ATTRS})\}`)
const BLOCK = new RegExp(String.raw`^[ \t]*::(${NAME})\{(${ATTRS})\}[ \t]*$`)
const INLINE_ANYWHERE = new RegExp(String.raw`(^|[^:\w]):(${NAME})\{(${ATTRS})\}`, 'g')

/** `key="value"` pairs, or null when the text is anything else. */
export function parseDirectiveAttrs(body: string): Record<string, string> | null {
  if (!new RegExp(`^${ATTRS}$`).test(body)) return null
  const attrs: Record<string, string> = {}
  for (const m of body.matchAll(/([A-Za-z][\w-]*)="([^"\n]*)"/g)) attrs[m[1]] = m[2]
  return attrs
}

/** An inline directive at the start of `text`, with the text it spans. */
export function matchInlineDirective(text: string): { directive: CodexDirective; raw: string } | null {
  const m = INLINE.exec(text)
  const attrs = m ? parseDirectiveAttrs(m[2]) : null
  return m && attrs ? { directive: { name: m[1], attrs, block: false }, raw: m[0] } : null
}

/** A line that holds one block directive and nothing else. */
export function matchBlockDirective(line: string): CodexDirective | null {
  const m = BLOCK.exec(line)
  const attrs = m ? parseDirectiveAttrs(m[2]) : null
  return m && attrs ? { name: m[1], attrs, block: true } : null
}

function baseName(path: string): string {
  return (
    path
      .replace(/[\\/]+$/, '')
      .split(/[\\/]/)
      .pop() || path
  )
}

function readableName(name: string): string {
  const words = name.replace(/^codex-/, '').replace(/-/g, ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/** What a directive reads as: a cited file's name, a completion's title, or its own name. */
export function directiveLabel(directive: CodexDirective): string {
  const { name, attrs } = directive
  if (name === FILE_CITATION_DIRECTIVE && attrs.path) return baseName(attrs.path)
  if (name === BROWSER_COMPLETE_DIRECTIVE && attrs.title) return attrs.title
  const detail = attrs.title || (attrs.path ? baseName(attrs.path) : '') || attrs.label || attrs.name || ''
  return detail ? `${readableName(name)}: ${detail}` : readableName(name)
}

/** Lines of `text` outside fenced code, with a callback for each such line. */
function mapProseLines(text: string, map: (line: string) => string): string {
  let fence: string | null = null
  return text
    .split('\n')
    .map((line) => {
      const marker = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line)?.[1]
      if (marker) {
        if (fence === null) fence = marker
        else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null
        return line
      }
      return fence === null ? map(line) : line
    })
    .join('\n')
}

/** Replace inline directives outside inline code spans. */
function replaceInline(line: string, replace: (directive: CodexDirective) => string): string {
  return line
    .split(/(`+[^`]*`+)/)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part.replace(INLINE_ANYWHERE, (whole, lead: string, name: string, body: string) => {
            const attrs = parseDirectiveAttrs(body)
            return attrs ? lead + replace({ name, attrs, block: false }) : whole
          }),
    )
    .join('')
}

const plain = (label: string): string => label.replace(/[`_*]/g, '')

/**
 * The text with every directive outside code turned into readable markdown:
 * an inline one becomes its label as inline code, a block line an italic line.
 */
export function codexDirectivesToMarkdown(text: string): string {
  if (!text.includes('{')) return text
  return mapProseLines(text, (line) => {
    const block = matchBlockDirective(line)
    if (block) return `_${plain(directiveLabel(block))}_`
    return replaceInline(line, (directive) => `\`${plain(directiveLabel(directive))}\``)
  })
}
