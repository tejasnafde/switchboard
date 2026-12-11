/**
 * Typed readings of tool output: search hits, file excerpts, ANSI-coloured
 * command output, the short meta text beside a tool row, and file paths in
 * prose. Pure data, no DOM, so the phones can share the rules.
 */

export type ToolKind = 'search' | 'read' | 'command' | 'edit' | 'write' | 'web' | 'agent' | 'todo' | 'mcp' | 'other'

export interface SearchHit {
  line?: number
  text: string
}

export interface SearchFile {
  path: string
  hits: SearchHit[]
}

export interface ParsedSearch {
  files: SearchFile[]
  /** Match lines, or the per-file counts of a count-mode search. Zero for a list of paths. */
  matchCount: number
  pattern?: string
}

export interface ParsedRead {
  path?: string
  startLine: number
  lines: string[]
}

export type AnsiColor = 'red' | 'green' | 'yellow' | 'blue' | 'magenta' | 'cyan' | 'white' | 'gray'

export interface AnsiSegment {
  text: string
  fg?: AnsiColor
  bold?: boolean
  dim?: boolean
}

export interface FileMention {
  path: string
  line?: number
  endLine?: number
}

/** Lower-cased tool name (and ACP kind) to its kind. */
const KINDS: Record<string, ToolKind> = {
  grep: 'search',
  glob: 'search',
  search: 'search',
  search_files: 'search',
  list_files: 'search',
  list: 'search',
  ls: 'search',
  rg: 'search',
  find: 'search',
  read: 'read',
  read_file: 'read',
  view: 'read',
  bash: 'command',
  shell: 'command',
  local_shell: 'command',
  exec_command: 'command',
  execute: 'command',
  terminal: 'command',
  bashoutput: 'command',
  edit: 'edit',
  multiedit: 'edit',
  apply_patch: 'edit',
  notebookedit: 'edit',
  delete: 'edit',
  move: 'edit',
  patch: 'edit',
  write: 'write',
  write_file: 'write',
  create_file: 'write',
  webfetch: 'web',
  websearch: 'web',
  web_search: 'web',
  fetch: 'web',
  task: 'agent',
  agent: 'agent',
  todowrite: 'todo',
  todoread: 'todo',
  update_plan: 'todo',
}

export function toolKindOf(name: string): ToolKind {
  const trimmed = name.trim()
  if (/^mcp__/i.test(trimmed)) return 'mcp'
  const lower = trimmed.toLowerCase()
  const direct = KINDS[lower]
  if (direct) return direct
  // Codex reports an MCP call as `server:tool`.
  if (/^[\w.-]+:[\w.-]+$/.test(trimmed)) return 'mcp'
  // An ACP agent may title the call ("Read src/a.ts"): its first word names it.
  const first = /^([A-Za-z_]+)\s/.exec(trimmed)?.[1]?.toLowerCase()
  return (first && KINDS[first]) || 'other'
}

function asRecord(input: unknown): Record<string, unknown> {
  return input !== null && typeof input === 'object' ? (input as Record<string, unknown>) : {}
}

function pickString(o: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = o[k]
    if (typeof v === 'string' && v.length > 0) return v
  }
  return undefined
}

function pickNumber(o: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const k of keys) {
    const v = o[k]
    if (typeof v === 'number' && Number.isFinite(v)) return v
    if (typeof v === 'string' && /^\d+$/.test(v)) return Number(v)
  }
  return undefined
}

const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g
// CSI (with its parameters), OSC (to BEL or ST), and the two-byte escapes.
const ESCAPE = /\u001b(?:\[([0-9;?]*)([@-~])|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/g

function stripAnsi(text: string): string {
  return text.replace(ESCAPE, '')
}

function contentLines(output: string): string[] {
  const lines = stripAnsi(output.replace(SYSTEM_REMINDER, '')).replace(/\r\n/g, '\n').split('\n')
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
  return lines
}

function looksLikePath(text: string): boolean {
  if (text.length === 0 || text.length > 400 || /^\s/.test(text) || /\s$/.test(text)) return false
  if (/[\t<>|"*?]/.test(text)) return false
  return /[\\/]/.test(text) || /\.[A-Za-z0-9]{1,10}$/.test(text)
}

const MATCH_LINE = /^(.+?):(\d+):(.*)$/
const CONTEXT_LINE = /^(.+?)-(\d+)-(.*)$/
const COUNT_LINE = /^(.+?):(\d+)$/
const HEADING_HIT = /^(\d+)([:-])(.*)$/
const EMPTY_RESULT = /^no (?:matches|files|results)(?: found)?\.?$/i
const FOUND_HEADER = /^found \d+ (?:files?|matches?|results?)/i
/** "[Showing results with pagination = ...]" and similar notes. */
const BRACKET_NOTE = /^\[.*\]$/

export function parseSearchOutput(output: string, input: unknown): ParsedSearch | null {
  const record = asRecord(input)
  const pattern = pickString(record, 'pattern', 'query', 'regex')
  const withPattern = (files: SearchFile[], matchCount: number): ParsedSearch =>
    pattern === undefined ? { files, matchCount } : { files, matchCount, pattern }

  const lines = contentLines(output).filter((l) => !BRACKET_NOTE.test(l.trim()))
  const body = lines.length > 0 && FOUND_HEADER.test(lines[0].trim()) ? lines.slice(1) : lines
  const nonBlank = body.filter((l) => l.trim() !== '')
  if (nonBlank.length === 0) return lines.length > 0 ? withPattern([], 0) : null
  if (nonBlank.length === 1 && EMPTY_RESULT.test(nonBlank[0].trim())) return withPattern([], 0)

  const files: SearchFile[] = []
  const byPath = new Map<string, SearchFile>()
  const fileFor = (path: string): SearchFile => {
    let file = byPath.get(path)
    if (!file) {
      file = { path, hits: [] }
      byPath.set(path, file)
      files.push(file)
    }
    return file
  }
  let matchCount = 0
  let unread = 0
  let heading: SearchFile | null = null
  // Context lines (`path-N-text`) can come before their file's first match.
  const matchedPaths = new Set(body.map((l) => MATCH_LINE.exec(l)?.[1]).filter((p) => p !== undefined))

  for (let i = 0; i < body.length; i++) {
    const line = body[i]
    if (line.trim() === '') {
      heading = null
      continue
    }
    if (line === '--') continue
    const headingHit = heading ? HEADING_HIT.exec(line) : null
    if (heading && headingHit) {
      if (headingHit[2] === ':') {
        heading.hits.push({ line: Number(headingHit[1]), text: headingHit[3] })
        matchCount++
      }
      continue
    }
    const match = MATCH_LINE.exec(line)
    if (match && looksLikePath(match[1])) {
      fileFor(match[1]).hits.push({ line: Number(match[2]), text: match[3] })
      matchCount++
      heading = null
      continue
    }
    const context = CONTEXT_LINE.exec(line)
    if (context && matchedPaths.has(context[1])) continue
    const count = COUNT_LINE.exec(line)
    if (count && looksLikePath(count[1])) {
      fileFor(count[1])
      matchCount += Number(count[2])
      continue
    }
    if (looksLikePath(line)) {
      const file = fileFor(line)
      // Ripgrep's heading mode: a path line followed by `N:text` lines.
      heading = HEADING_HIT.test(body[i + 1] ?? '') ? file : null
      continue
    }
    unread++
  }

  if (files.length === 0 || unread * 2 > nonBlank.length) return null
  return withPattern(files, matchCount)
}

const NUMBERED_LINE = /^\s*(\d+)(?:\t|→)(.*)$/

export function parseReadOutput(output: string, input: unknown): ParsedRead | null {
  const record = asRecord(input)
  const path = pickString(record, 'file_path', 'path', 'filePath', 'absolute_path', 'notebook_path')
  const lines = output.replace(SYSTEM_REMINDER, '').replace(/\r\n/g, '\n').split('\n')
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
  if (lines.length === 0) return null
  const withPath = (read: Omit<ParsedRead, 'path'>): ParsedRead => (path === undefined ? read : { path, ...read })

  const numbered = lines.map((l) => NUMBERED_LINE.exec(l))
  if (numbered.every((m) => m !== null)) {
    const matches = numbered as RegExpExecArray[]
    return withPath({ startLine: Number(matches[0][1]), lines: matches.map((m) => m[2]) })
  }
  const offset = pickNumber(record, 'offset', 'start_line', 'startLine', 'line')
  return withPath({ startLine: offset !== undefined && offset > 0 ? offset : 1, lines })
}

const BASE_COLORS: AnsiColor[] = ['gray', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white']

export function parseAnsi(text: string): AnsiSegment[] {
  const segments: AnsiSegment[] = []
  let fg: AnsiColor | undefined
  let bold = false
  let dim = false
  const push = (chunk: string) => {
    if (chunk.length === 0) return
    const last = segments[segments.length - 1]
    if (last && last.fg === fg && !!last.bold === bold && !!last.dim === dim) {
      last.text += chunk
      return
    }
    const segment: AnsiSegment = { text: chunk }
    if (fg) segment.fg = fg
    if (bold) segment.bold = true
    if (dim) segment.dim = true
    segments.push(segment)
  }

  let cursor = 0
  for (const match of text.matchAll(ESCAPE)) {
    push(text.slice(cursor, match.index))
    cursor = match.index + match[0].length
    const [, params, final] = match
    if (final !== 'm' || params === undefined || params.includes('?')) continue
    const codes = params === '' ? [0] : params.split(';').map((p) => (p === '' ? 0 : Number(p)))
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i]
      if (code === 0) {
        fg = undefined
        bold = false
        dim = false
      } else if (code === 1) bold = true
      else if (code === 2) dim = true
      else if (code === 22) {
        bold = false
        dim = false
      } else if (code >= 30 && code <= 37) fg = BASE_COLORS[code - 30]
      else if (code >= 90 && code <= 97) fg = BASE_COLORS[code - 90]
      else if (code === 39) fg = undefined
      else if (code === 38 || code === 48) {
        // Extended colours: 5;n or 2;r;g;b. Skip their parameters.
        i += codes[i + 1] === 5 ? 2 : codes[i + 1] === 2 ? 4 : 0
      }
    }
  }
  push(text.slice(cursor))
  return segments
}

function searchMeta(parsed: ParsedSearch): string {
  if (parsed.files.length === 0) return 'No matches'
  const files = `${parsed.files.length} file${parsed.files.length === 1 ? '' : 's'}`
  return parsed.matchCount > 0 ? `${parsed.matchCount} match${parsed.matchCount === 1 ? '' : 'es'} in ${files}` : files
}

function lineRange(start: number, end: number): string {
  return end > start ? `L${start}-${end}` : `L${start}`
}

const EXIT_LINE = /^\s*(?:exit code|exit status|process exited with code)\s*:?\s*(-?\d+)\b/i

function exitCodeOf(output: string): number | null {
  const lines = contentLines(output)
  const candidates = [...lines.slice(0, 2), ...lines.slice(-3)]
  for (const line of candidates) {
    const code = EXIT_LINE.exec(line)?.[1]
    if (code !== undefined) return Number(code)
  }
  return null
}

export function toolResultMeta(
  name: string,
  input: unknown,
  output: string | undefined,
  isError?: boolean,
): string | null {
  const kind = toolKindOf(name)
  if (kind === 'search') {
    if (output === undefined || isError) return null
    const parsed = parseSearchOutput(output, input)
    return parsed ? searchMeta(parsed) : null
  }
  if (kind === 'read') {
    const record = asRecord(input)
    const offset = pickNumber(record, 'offset', 'start_line', 'startLine')
    const limit = pickNumber(record, 'limit')
    const parsed = output !== undefined && !isError ? parseReadOutput(output, input) : null
    if (parsed) {
      if (offset === undefined && limit === undefined) {
        return `${parsed.lines.length} line${parsed.lines.length === 1 ? '' : 's'}`
      }
      return lineRange(parsed.startLine, parsed.startLine + parsed.lines.length - 1)
    }
    if (offset !== undefined && limit !== undefined && limit > 0) return lineRange(offset, offset + limit - 1)
    return null
  }
  if (kind === 'command') {
    if (output === undefined) return null
    const code = exitCodeOf(output)
    return code !== null && code !== 0 ? `Exit ${code}` : null
  }
  return null
}

/** Extensions a bare file name (no directory) must carry, so `console.log` is not a file. */
const BARE_EXTENSIONS = new Set(
  (
    'ts tsx js jsx mjs cjs mts cts json jsonc md mdx py pyi go rs kt kts java swift c h cc cpp hpp cs rb php ' +
    'sh bash zsh fish ps1 yml yaml toml ini cfg conf css scss sass less html htm xml svg sql txt csv lock ' +
    'gradle properties plist vue svelte astro dart lua scala ex exs erl hs ml clj proto graphql gql tf hcl ' +
    'png jpg jpeg gif webp pdf ipynb'
  ).split(' '),
)

const LINE_SUFFIX = /(?::(\d+)(?:-(\d+)|:\d+)?|#L(\d+)(?:-L?(\d+))?)$/

export function fileMentionOf(text: string): FileMention | null {
  const raw = text.trim()
  if (raw.length === 0 || raw.length > 400 || /\s/.test(raw)) return null
  if (/^[a-z][\w+.-]*:\/\//i.test(raw) || /^(?:www\.|mailto:)/i.test(raw)) return null
  if (/[()<>"'`{}*?|=,;!$\[\]]/.test(raw)) return null

  const suffix = LINE_SUFFIX.exec(raw)
  const path = suffix ? raw.slice(0, suffix.index) : raw
  // A Windows drive letter is the only colon a path may keep.
  if (/:/.test(path.replace(/^[A-Za-z]:[\\/]/, ''))) return null

  const base = path.split(/[\\/]/).pop() ?? ''
  const ext = /^(.*[A-Za-z0-9_-].*)\.([A-Za-z][A-Za-z0-9]{0,9})$/.exec(base)
  if (!ext || !/[A-Za-z]/.test(ext[1])) return null
  const hasDir = /[\\/]/.test(path)
  if (!hasDir && !BARE_EXTENSIONS.has(ext[2].toLowerCase())) return null

  const mention: FileMention = { path }
  const start = suffix?.[1] ?? suffix?.[3]
  const end = suffix?.[2] ?? suffix?.[4]
  if (start !== undefined) mention.line = Number(start)
  if (end !== undefined && Number(end) > Number(start)) mention.endLine = Number(end)
  return mention
}
