/** Repairs to a flowchart's source for things agents often write and Mermaid does not take. */

/**
 * Mermaid's flowchart grammar reserves plain words such as `call` and `end`, so
 * a node with one of them as its id fails the whole diagram. Agents write such
 * ids often. This renames them (`call` becomes `call_`) where they stand as a
 * node id; quoted text, |edge labels| and real keywords stay as they are.
 */
const WORD =
  '(?:call|end|click|style|class|classDef|linkStyle|graph|flowchart|subgraph|href|interpolate|_self|_blank|_parent|_top)(?!\\w)'
const LINK_END = '(?:--[->xo]|==[=>xo]|-\\.+-[>xo]?|~~~)'
const LINK_START = '[<xo]?(?:--|==|-\\.|~~~)'
const SHAPE = '[[({>]'

/** A `---` settings block before the diagram, which is YAML and stays as written. */
const FRONT_MATTER = '(?<![^])\\s*---[^]*?\\n[ \\t]*---'

const TOKEN = new RegExp(
  [
    FRONT_MATTER,
    '"[^"]*"',
    '\\|[^|\\n]*\\|',
    '%%.*',
    // The first node of a statement. A bare word here is a keyword (`end` closes a subgraph).
    `(?<=(?:^|;)[ \\t]*)(${WORD})(?=[ \\t]*(?:&|:::|${SHAPE}|${LINK_START}))`,
    // A node after a link, an edge label or `&`.
    `(?<=(?:${LINK_END}|\\||&)[ \\t]*)(${WORD})(?=[ \\t]*(?:$|;|&|:::|${SHAPE}|${LINK_START}))`,
  ].join('|'),
  'gm',
)
const STYLED = /"[^"]*"|^([ \t]*(?:style|class|click)[ \t]+)([\w-]+(?:,[ \t]*[\w-]+)*)(?=[ \t])/gm

const isFlowchart = (source: string): boolean => /^\s*(?:flowchart|graph)\b/m.test(source)

const LABEL = new RegExp(`(${FRONT_MATTER}|%%.*)|"[^"]*"|\\|[^|\\n]*\\||\\[[^\\]"\\n]*\\]`, 'g')
const BREAK_OR_ANGLE = /<br\s*\/?>|[<>]/gi

/**
 * With HTML labels off, Mermaid drops `>` and anything that looks like a tag
 * from a flowchart label: `f() -> Promise<void>` was drawn as `f() - Promise`.
 * Its own entity codes keep them. <br> stays a line break.
 */
export function escapeLabelAngles(source: string): string {
  if (!isFlowchart(source)) return source
  return source.replace(LABEL, (label: string, skipped?: string) =>
    skipped !== undefined ? label : label.replace(BREAK_OR_ANGLE, (m) => (m === '<' ? '#lt;' : m === '>' ? '#gt;' : m)),
  )
}

export function renameReservedIds(source: string): string {
  if (!isFlowchart(source)) return source
  const renamed = new Map<string, string>()
  const code = source.replace(/"[^"]*"|%%.*/g, '""')
  const rename = (word: string): string => {
    let id = `${word}_`
    while (source.includes(id)) id += '_'
    renamed.set(word, id)
    return id
  }
  const out = source.replace(TOKEN, (match: string, first?: string, later?: string) => {
    const word = first ?? later
    if (!word) return match
    const known = renamed.get(word)
    if (known) return known
    // A node that never gets a label shows its id, so keep the original word on it.
    const labelled = new RegExp(`(?<!\\w)${word}[ \\t]*(?:${SHAPE}|@)`).test(code)
    return labelled ? rename(word) : `${rename(word)}["${word}"]`
  })
  return out.replace(STYLED, (match, keyword?: string, ids?: string) =>
    ids ? keyword + ids.replace(/[\w-]+/g, (id) => renamed.get(id) ?? id) : match,
  )
}
