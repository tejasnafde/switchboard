/**
 * Directives Codex writes into its message text: `:name[label]{key="value" ...}`
 * inline in a sentence (the label is optional, values take double or single
 * quotes with backslash escapes), and `::name{key="value"}` alone on a line.
 * They are plain text in an `agentMessage` item, not items of their own (the
 * Codex app parses the text too). Known ones: `:codex-file-citation{path purpose}`,
 * `::browser-complete{title}` and `:codex-followup[label]{prompt}`, a suggested
 * next message that `extractFollowUps` lifts out of the text.
 * Never shown raw: the desktop draws chips and activity rows from them, the
 * phones read them through `codexDirectivesToMarkdown`.
 */

export interface CodexDirective {
  name: string
  label?: string
  attrs: Record<string, string>
  block: boolean
}

export const FILE_CITATION_DIRECTIVE = 'codex-file-citation'
export const BROWSER_COMPLETE_DIRECTIVE = 'browser-complete'
export const FOLLOW_UP_DIRECTIVE = 'codex-followup'

const VALUE = String.raw`"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'`
const ATTRS = String.raw`(?:\s*[A-Za-z][\w-]*=(?:${VALUE}))*\s*`
const NAME = String.raw`[a-z][a-z0-9-]*`
const LABEL = String.raw`(?:\[((?:[^\]\\\n]|\\.)*)\])?`
const INLINE = new RegExp(String.raw`^:(${NAME})${LABEL}\{(${ATTRS})\}`)
const BLOCK = new RegExp(String.raw`^[ \t]*::(${NAME})${LABEL}\{(${ATTRS})\}[ \t]*$`)
const INLINE_ANYWHERE = new RegExp(String.raw`(^|[^:\w]):(${NAME})${LABEL}\{(${ATTRS})\}`, 'g')

const unescape = (value: string): string => value.replace(/\\(.)/g, '$1')

/** `key="value"` (or `key='value'`) pairs, or null when the text is anything else. */
export function parseDirectiveAttrs(body: string): Record<string, string> | null {
  if (!new RegExp(`^${ATTRS}$`).test(body)) return null
  const attrs: Record<string, string> = {}
  for (const m of body.matchAll(new RegExp(String.raw`([A-Za-z][\w-]*)=(${VALUE})`, 'g'))) {
    attrs[m[1]] = unescape(m[2].slice(1, -1))
  }
  return attrs
}

function directive(name: string, label: string | undefined, body: string, block: boolean): CodexDirective | null {
  const attrs = parseDirectiveAttrs(body)
  if (!attrs) return null
  return label === undefined ? { name, attrs, block } : { name, label: unescape(label), attrs, block }
}

/** An inline directive at the start of `text`, with the text it spans. */
export function matchInlineDirective(text: string): { directive: CodexDirective; raw: string } | null {
  const m = INLINE.exec(text)
  const found = m && directive(m[1], m[2], m[3], false)
  return m && found ? { directive: found, raw: m[0] } : null
}

/** A line that holds one block directive and nothing else. */
export function matchBlockDirective(line: string): CodexDirective | null {
  const m = BLOCK.exec(line)
  return m && directive(m[1], m[2], m[3], true)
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
  if (directive.label) return directive.label
  if (name === FILE_CITATION_DIRECTIVE && attrs.path) return baseName(attrs.path)
  if (name === BROWSER_COMPLETE_DIRECTIVE && attrs.title) return attrs.title
  const detail = attrs.title || (attrs.path ? baseName(attrs.path) : '') || attrs.label || attrs.name || ''
  return detail ? `${readableName(name)}: ${detail}` : readableName(name)
}

/** Lines of `text` outside fenced code, with a callback for each such line (null drops it). */
function mapProseLines(text: string, map: (line: string, last: boolean) => string | null): string {
  let fence: string | null = null
  const lines = text.split('\n')
  return lines
    .map((line, i) => {
      const marker = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line)?.[1]
      if (marker) {
        if (fence === null) fence = marker
        else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null
        return line
      }
      return fence === null ? map(line, i === lines.length - 1) : line
    })
    .filter((line) => line !== null)
    .join('\n')
}

/** Replace inline directives outside inline code spans; a null replacement keeps the directive. */
function replaceInline(line: string, replace: (directive: CodexDirective) => string | null): string {
  return line
    .split(/(`+[^`]*`+)/)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part.replace(
            INLINE_ANYWHERE,
            (whole, lead: string, name: string, label: string | undefined, body: string) => {
              const found = directive(name, label, body, false)
              const replaced = found && replace(found)
              return replaced === null ? whole : lead + replaced
            },
          ),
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

export interface FollowUpSuggestion {
  label: string
  prompt: string
}

const LIST_MARKER_ONLY = /^[ \t]*(?:[-*+]|\d+[.)])?[ \t]*$/
const PARTIAL_FOLLOW_UP = `:${FOLLOW_UP_DIRECTIVE}[`

/**
 * Lift `:codex-followup[label]{prompt="..."}` suggestions out of a reply: the
 * text without them (a list item left empty goes too, and so does a half-written
 * one at the end of a streaming reply) and the suggestions in order. A follow-up
 * with no prompt sends its label. Directives inside code stay.
 */
export function extractFollowUps(text: string): { text: string; followUps: FollowUpSuggestion[] } {
  if (!text.includes(`:${FOLLOW_UP_DIRECTIVE}`)) return { text, followUps: [] }
  const followUps: FollowUpSuggestion[] = []
  let changed = false
  const out = mapProseLines(text, (line, last) => {
    let next = replaceInline(line, (directive) => {
      if (directive.name !== FOLLOW_UP_DIRECTIVE) return null
      const label = (directive.label ?? '').trim() || directive.attrs.prompt || ''
      const prompt = directive.attrs.prompt || label
      if (label) followUps.push({ label, prompt })
      return ''
    })
    const partial = last ? next.indexOf(PARTIAL_FOLLOW_UP) : -1
    if (partial >= 0) next = next.slice(0, partial)
    if (next === line) return line
    changed = true
    return LIST_MARKER_ONLY.test(next) ? null : next.trimEnd()
  })
  return { text: changed ? out.trimEnd() : out, followUps }
}
