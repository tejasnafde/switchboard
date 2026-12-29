/**
 * Pick the one field of a tool call that says what it is doing, instead of
 * dumping JSON. Covers Claude's tool names and the Codex/OpenCode spellings.
 *
 * Shared by all three UI surfaces (desktop, mobile, native Android) so a
 * Bash call reads "Terminal" everywhere instead of "Bash" on one client and
 * "Terminal" on another. Desktop parses `ToolCall.input` from a JSON string
 * before calling `summarizeTool`; mobile and this module's own consumers
 * pass an already-parsed value. Android has no TypeScript runtime, so
 * `ThreadPresentation.kt`'s `toolSummary` mirrors these rules by hand -
 * see `tests/fixtures/tool-summary-cases.json` for the cross-checked cases.
 */

export interface ToolSummary {
  /** Human name for the header, e.g. "Bash" -> "Terminal". */
  title: string
  /** The one-line what-it-is-doing. Empty when the tool takes no useful arg. */
  detail: string
  /** Render `detail` in the mono face (commands, paths, patterns). */
  mono: boolean
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null
}

function asRecord(input: unknown): Record<string, unknown> {
  return input !== null && typeof input === 'object' ? (input as Record<string, unknown>) : {}
}

/** First non-empty string among the given keys. */
function pick(o: Record<string, unknown>, ...keys: string[]): string | null {
  for (const k of keys) {
    const v = str(o[k])
    if (v !== null) return v
  }
  return null
}

/** Collapse whitespace and cap length so a row stays one line. */
export function condense(s: string, max = 140): string {
  const flat = s.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

/** Last two segments - agent paths are deep and the tail identifies the file. */
export function shortenPath(p: string): string {
  const parts = p.split('/').filter(Boolean)
  if (parts.length <= 2) return p
  return `…/${parts.slice(-2).join('/')}`
}

const TITLES: Record<string, string> = {
  bash: 'Terminal',
  shell: 'Terminal',
  read: 'Read',
  read_file: 'Read',
  write: 'Write',
  write_file: 'Write',
  edit: 'Edit',
  apply_patch: 'Edit',
  multiedit: 'Edit',
  grep: 'Search',
  search_files: 'Search',
  // Bare "search" is the Agent Client Protocol tool-call `kind` OpenCode
  // reports (`update.kind` in opencode-acp-adapter.ts) - not a Claude/Codex
  // spelling, but the same one-word category as grep/search_files.
  search: 'Search',
  glob: 'Find files',
  list_files: 'List files',
  ls: 'List files',
  webfetch: 'Fetch',
  fetch: 'Fetch',
  websearch: 'Web search',
  task: 'Subagent',
  // Desktop's classifyTool also treated a bare "agent" tool name as the
  // subagent kind; mobile did not, so it is folded in here.
  agent: 'Subagent',
  todowrite: 'Plan',
  // Codex's own checklist tool (see codex-adapter.ts) - not TodoWrite, but
  // the same "Plan" concept with a differently-shaped payload.
  update_plan: 'Plan',
  notebookedit: 'Edit notebook',
  toolsearch: 'Load tools',
  croncreate: 'Schedule a prompt',
  cronlist: 'List scheduled prompts',
  crondelete: 'Delete a scheduled prompt',
  taskstop: 'Stop a background task',
}

/** `echo x;`, `cd dir &&` or a comment before the command that matters. A segment with a pipe, redirect or `$` is kept. */
const LEAD_IN =
  /^\s*(?:#[^\n]*\n|(?:cd|date|echo|pwd|setopt)(?![^\s;&])(?:[^#;&|<>`$()'"\n\\]|'[^']*'|"[^"`$\\]*")*(?:;|&&|\n))\s*/

/** The command without its small first steps, so the row starts at the work. The opened row shows it whole. */
function withoutLeadIn(command: string): string {
  let rest = command
  for (let match = LEAD_IN.exec(rest); match && match[0].length < rest.length; match = LEAD_IN.exec(rest)) {
    rest = rest.slice(match[0].length)
  }
  return rest
}

/** "upcoming_events" and "UpcomingEvents" -> "Upcoming events". A title with spaces or a path stays as the agent wrote it. */
function humanizeToolName(name: string): string {
  if (!/^[\w-]+$/.test(name)) return name
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .toLowerCase()
  return words ? words[0].toUpperCase() + words.slice(1) : name
}

/** Claude and ACP agents `mcp__server__tool`, Codex `server:tool`. */
const MCP_TOOL = /^(?:mcp__(.+?)__(.+)|([\w.-]+):([\w.-]+))$/i

/** "claude_ai_Google_Drive" -> "Google Drive"; any other server keeps its name. */
const serverName = (server: string) =>
  server
    .replace(/^claude_ai_/, '')
    .replace(/_+/g, ' ')
    .trim()

function toolTitle(toolName: string): string {
  const mcp = MCP_TOOL.exec(toolName)
  if (!mcp) return humanizeToolName(toolName)
  return `${humanizeToolName(mcp[2] ?? mcp[4])} · ${serverName(mcp[1] ?? mcp[3])}`
}

/** Claude `mcp__switchboard__x`, OpenCode `switchboard_x`, Codex `switchboard:x`. */
const SWITCHBOARD_TOOL = /^(?:mcp__switchboard__|switchboard[_:])(\w+)$/

/** "#612" from a number, "612", "#612" or a pull request URL. */
function prLabel(v: unknown): string {
  if (typeof v === 'number') return `#${v}`
  const s = str(v)?.trim()
  if (!s) return ''
  const n = /^#?(\d+)$/.exec(s)?.[1] ?? /\/(?:pull|pull-requests)\/(\d+)/.exec(s)?.[1]
  return n ? `#${n}` : condense(s, 60)
}

const withPr = (o: Record<string, unknown>, rest: string) => [prLabel(o.pr), rest].filter(Boolean).join(' · ')

const none = () => ''
const field = (key: string) => (o: Record<string, unknown>) => condense(pick(o, key) ?? '')
const linkedPr = (o: Record<string, unknown>) => prLabel(o.pr ?? o.number)

/**
 * The Switchboard MCP server's tools (src/main/mcp). Their arguments are
 * review text and PR descriptions in Markdown, which the generic rule would
 * show raw, so each gets an action and the one field that identifies it.
 */
const SWITCHBOARD_TOOLS = new Map<
  string,
  { title: string; detail: (o: Record<string, unknown>) => string; mono?: boolean }
>(
  Object.entries({
    create_pull_request: { title: 'Open pull request', detail: (o) => condense(pick(o, 'title') ?? '') },
    reply_to_conversation: { title: 'Reply', detail: (o) => prLabel(o.pr) },
    resolve_conversation: { title: 'Resolve', detail: (o) => prLabel(o.pr) },
    rerun_check: { title: 'Re-run check', detail: (o) => prLabel(o.pr) },
    comment_on_line: {
      title: 'Comment on line',
      detail: (o) => {
        const path = pick(o, 'path')
        return path ? `${shortenPath(path)}${typeof o.line === 'number' ? `:${o.line}` : ''}` : ''
      },
      mono: true,
    },
    draft_review: {
      title: 'Draft review',
      detail: (o) => {
        const n = Array.isArray(o.comments) ? o.comments.length : 0
        return withPr(o, n > 0 ? `${n} ${n === 1 ? 'comment' : 'comments'}` : '')
      },
    },
    get_pr_status: { title: 'PR status', detail: (o) => prLabel(o.pr) },
    list_pr_conversations: { title: 'PR conversations', detail: (o) => prLabel(o.pr) },
    get_pr_diff: { title: 'PR diff', detail: (o) => withPr(o, shortenPath(pick(o, 'path') ?? '')) },
    send_agent_message: { title: 'Send to session', detail: none },
    list_agent_sessions: { title: 'List sessions', detail: none },
    link_pull_request: { title: 'Link pull request', detail: linkedPr },
    unlink_pull_request: { title: 'Unlink pull request', detail: linkedPr },
    list_thread_pull_requests: { title: 'Linked pull requests', detail: none },
    withdraw_approval: { title: 'Withdraw approval card', detail: none },
    list_agents: { title: 'Check agents and usage', detail: none },
    list_machines: { title: 'List devices', detail: none },
    list_projects: { title: 'List projects', detail: field('query') },
    add_project: { title: 'Add project', detail: (o) => shortenPath(pick(o, 'path') ?? ''), mono: true },
    list_recent_chats: { title: 'List recent chats', detail: none },
    search_chats: { title: 'Search chats', detail: field('query') },
    read_chat: { title: 'Read chat', detail: none },
    start_chat: { title: 'Start chat', detail: none },
    send_to_chat: { title: 'Send to chat', detail: none },
    rename_chat: { title: 'Rename chat', detail: field('title') },
    stop_chat: { title: 'Stop chat', detail: none },
    settle_chat: { title: 'Settle this chat', detail: none },
    start_children: { title: 'Start child chats', detail: none },
    list_children: { title: 'Check child chats', detail: none },
    read_child: { title: 'Read child chat', detail: none },
    interrupt_child: { title: 'Stop child chat', detail: none },
    move_child: { title: 'Move child chat to another account', detail: none },
    settle_children: { title: 'Settle child chats', detail: none },
    report_to_hub: { title: 'Report to parent chat', detail: none },
    own_dependencies: { title: 'Get own copy of dependencies', detail: none },
    request_secret: { title: 'Ask for a secret', detail: field('title') },
    preview_visual: { title: 'Preview visual', detail: field('kind') },
    device_list: { title: 'List phones and emulators', detail: none },
    device_open: { title: 'Open device', detail: none },
    device_screenshot: { title: 'Take device screenshot', detail: none },
    device_control: { title: 'Control device', detail: field('command') },
    device_close: { title: 'Close device', detail: none },
  }),
)

function summarizeSwitchboardTool(toolName: string, input: unknown): ToolSummary | null {
  const tool = SWITCHBOARD_TOOLS.get(SWITCHBOARD_TOOL.exec(toolName)?.[1] ?? '')
  if (!tool) return null
  const o = asRecord(input)
  // Codex nests an MCP call's arguments (codex-adapter.ts `codexToolInput`).
  const args = o.arguments !== undefined ? asRecord(o.arguments) : o
  return { title: tool.title, detail: tool.detail(args), mono: tool.mono ?? false }
}

export function summarizeTool(toolName: string, input: unknown): ToolSummary {
  const switchboard = summarizeSwitchboardTool(toolName, input)
  if (switchboard) return switchboard
  const key = toolName.toLowerCase()
  const o = asRecord(input)
  const title = TITLES[key] ?? toolTitle(toolName)

  switch (key) {
    case 'bash':
    case 'shell': {
      // Codex sends argv as string[]; Claude sends a string.
      const raw = o.command
      const cmd = Array.isArray(raw) ? raw.filter((x) => typeof x === 'string').join(' ') : str(raw)
      return { title, detail: condense(withoutLeadIn(cmd ?? '')), mono: true }
    }

    case 'read':
    case 'read_file':
    case 'write':
    case 'write_file':
    case 'notebookedit': {
      const path = pick(o, 'file_path', 'path', 'filePath', 'notebook_path')
      return { title, detail: path ? shortenPath(path) : '', mono: true }
    }

    case 'edit':
    case 'multiedit': {
      const path = pick(o, 'file_path', 'path', 'filePath')
      // A move/rename carries both the source and destination path - desktop
      // used to be the only surface that called this out; folded into the
      // shared rule since it is strictly more informative than plain "Edit".
      const movePath = pick(o, 'move_path', 'movePath')
      if (movePath) {
        const from = path ? shortenPath(path) : ''
        return { title: 'Rename', detail: `${from} → ${shortenPath(movePath)}`, mono: true }
      }
      return { title, detail: path ? shortenPath(path) : '', mono: true }
    }

    case 'apply_patch': {
      // The patch body names its files; show those, not the diff.
      const patch = pick(o, 'patch', 'input', 'diff') ?? ''
      const files = [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1])
      if (files.length === 1) return { title, detail: shortenPath(files[0]), mono: true }
      if (files.length > 1) return { title, detail: `${files.length} files`, mono: false }
      return { title, detail: '', mono: false }
    }

    case 'grep':
    case 'search_files':
    case 'search': {
      const pattern = pick(o, 'pattern', 'query', 'regex')
      const where = pick(o, 'path', 'dir', 'directory')
      const scope = where ? ` in ${shortenPath(where)}` : ''
      return { title, detail: pattern ? condense(pattern + scope) : '', mono: true }
    }

    case 'glob':
      return { title, detail: condense(pick(o, 'pattern', 'query') ?? ''), mono: true }

    case 'list_files':
    case 'ls':
      return { title, detail: shortenPath(pick(o, 'path', 'dir', 'directory') ?? ''), mono: true }

    case 'webfetch':
    case 'fetch': {
      const url = pick(o, 'url', 'uri')
      // Host identifies it; a full URL just wraps.
      const host = url?.match(/^https?:\/\/([^/]+)/)?.[1]
      return { title, detail: host ?? condense(url ?? ''), mono: false }
    }

    case 'websearch':
      return { title, detail: condense(pick(o, 'query', 'q') ?? ''), mono: false }

    case 'task':
    case 'agent': {
      const desc = pick(o, 'description', 'prompt')
      return { title, detail: condense(desc ?? '', 80), mono: false }
    }

    case 'todowrite':
    case 'update_plan': {
      const todos = o.todos ?? o.plan ?? o.items
      const n = Array.isArray(todos) ? todos.length : 0
      return { title, detail: n > 0 ? `${n} ${n === 1 ? 'item' : 'items'}` : '', mono: false }
    }

    case 'toolsearch': {
      // "select:CronCreate,mcp__server__tool" names the tools; anything else is a search.
      const query = pick(o, 'query') ?? ''
      const names = /^select:(.+)$/.exec(query)?.[1]
      const detail = names ? names.split(',').map((name) => summarizeTool(name.trim(), {}).title) : [query]
      return { title, detail: condense(detail.join(', ')), mono: false }
    }

    default: {
      // Codex nests an MCP call's arguments (codex-adapter.ts `codexToolInput`).
      const args = MCP_TOOL.test(toolName) && o.arguments !== undefined ? asRecord(o.arguments) : o
      const code = pick(args, 'command', 'cmd', 'file_path', 'path', 'filePath', 'pattern')
      if (code !== null) return { title, detail: condense(code), mono: true }
      return {
        title,
        detail: condense(pick(args, 'query', 'url', 'uri', 'description', 'prompt', 'title', 'name') ?? ''),
        mono: false,
      }
    }
  }
}

/**
 * Ionicons name for a tool, so a feed of calls is scannable by shape rather
 * than by reading every title. Grouped by what the tool DOES: reads, writes,
 * searches and shells each get one glyph across all three providers.
 */
export function toolIcon(toolName: string): string {
  switch (toolName.toLowerCase()) {
    case 'bash':
    case 'shell':
      return 'terminal'
    case 'read':
    case 'read_file':
      return 'document-text-outline'
    case 'write':
    case 'write_file':
      return 'create-outline'
    case 'edit':
    case 'multiedit':
    case 'apply_patch':
    case 'notebookedit':
      return 'pencil'
    case 'grep':
    case 'search_files':
    case 'search':
    case 'glob':
      return 'search'
    case 'list_files':
    case 'ls':
      return 'folder-outline'
    case 'webfetch':
    case 'fetch':
    case 'websearch':
      return 'globe-outline'
    case 'task':
    case 'agent':
      return 'sparkles-outline'
    case 'todowrite':
    case 'update_plan':
      return 'checkbox-outline'
    default:
      return 'construct-outline'
  }
}
