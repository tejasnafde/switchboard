/**
 * What the user reads about a tool result or a Switchboard notice, kept apart
 * from what the agent is told. The agent's text names internal ids
 * (`agent_...`, `sbmcp_...`), worktree paths and instructions meant for it
 * ("Ask the user before you merge ...", "Use read_child ..."); none of that is
 * UI copy. A producer that knows the facts writes the user's line itself
 * (`hubStartSummary`); `userCopy` is the fallback for text that was written
 * for the agent, such as a stored row from an older build or a tool output.
 *
 * Every surface uses these rules: the desktop and Expo import them, Android
 * ports them in `ResultCopy.kt`, and both run `tests/fixtures/result-copy-cases.json`.
 */

/** Something the user can open from a one-line result: a chat by its id. */
export interface ResultLink {
  label: string
  kind: 'chat'
  targetId: string
}

/** The one line a tool row or a result row shows, its links, and whether it failed. */
export interface ResultLine {
  text: string
  links: ResultLink[]
  failed: boolean
}

/** Ids Switchboard makes for chats, cards, batches and messages. Never shown to the user. */
const INTERNAL_ID = /\b(?:agent|sbmcp|sbsec|hb|bcall|hubsettle|apr|pm)_[A-Za-z0-9][A-Za-z0-9_-]*/g

/** "(card sbmcp_1)" and similar asides that only carry an id. */
const ID_ASIDE = /\s*\((?:card|id|batch)\s+[A-Za-z]+_[A-Za-z0-9_-]+\)/g

/** A path inside a Switchboard worktree or clone, with the word that introduces it. */
const WORKTREE_PATH = /(?:\s+(?:in|at|under))?\s+\S*\/\.switchboard\/\S*/g

/** A sentence that tells the agent what to do next. */
const DIRECTIVE =
  /^(?:Ask|Use|Call|Do not|Don't|Carry on|Give|Wait|Tell|If you|You will|You get|You can|You withdrew|Check back|Read|Try|Send|Report|Put|Keep)\b/

/** A Switchboard tool name (`read_child`, `withdraw_approval`): a sentence that names one is for the agent. */
const TOOL_NAME =
  /\b(?:start|settle|read|interrupt|move|nudge|stop|withdraw|list|send|get|rerun|reply|resolve|draft|comment|create|link|unlink|own|report|preview)_[a-z_]+\b/

function sentences(line: string): string[] {
  return line.split(/(?<=[.!?])\s+(?=[A-Z"(])/)
}

/**
 * Text written for the agent, as the user should read it: no internal ids, no
 * worktree paths, no sentence addressed to the agent. Clean text passes
 * through unchanged, so running it twice is safe.
 */
export function userCopy(text: string): string {
  const lines: string[] = []
  for (const raw of text.split('\n')) {
    const kept = sentences(raw.trim())
      .filter((s) => s.length > 0 && !DIRECTIVE.test(s) && !TOOL_NAME.test(s))
      .join(' ')
    const line = kept
      .replace(ID_ASIDE, '')
      .replace(WORKTREE_PATH, '')
      .replace(INTERNAL_ID, '')
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/\s+([.,;:])/g, '$1')
      .replace(/[:;,]\s*$/, '')
      .trim()
    if (line.length > 0 && line !== '-') lines.push(line)
  }
  return lines.join('\n')
}

// ─── start_children ─────────────────────────────────────────────

/** One child in a `start_children` result. */
export interface HubStartedChild {
  childId: string
  title: string
  machine?: string
  problem?: string
}

const START_HEAD = /^Starting (\d+) child chats?\./
const START_LINE = /^- (.+): ([A-Za-z]+_[A-Za-z0-9_-]+)(?: on (.+?)(?:: (.*))?)?$/

/**
 * The `start_children` result the agent reads: one line per child with its id,
 * which `read_child` and the other child tools take.
 */
export function formatHubStartText(children: readonly HubStartedChild[], mainCheckoutLines: readonly string[]): string {
  const lines = children.map((c) =>
    c.machine
      ? `- ${c.title}: ${c.childId} on ${c.machine}${c.problem ? `: ${c.problem}` : ''}`
      : `- ${c.title}: ${c.childId}`,
  )
  return [
    `Starting ${children.length} child chat${children.length === 1 ? '' : 's'}. Each starts in its own ` +
      'worktree (or the project folder) and gets its brief as its first turn:',
    ...lines,
    ...mainCheckoutLines,
  ].join('\n')
}

/** The children of a `start_children` result, or null when the text is not one. */
export function parseHubStartText(text: string): HubStartedChild[] | null {
  const lines = text.split('\n')
  if (!START_HEAD.test(lines[0] ?? '')) return null
  const children: HubStartedChild[] = []
  for (const line of lines.slice(1)) {
    const m = START_LINE.exec(line)
    if (!m) continue
    children.push({
      childId: m[2],
      title: m[1],
      ...(m[3] ? { machine: m[3] } : {}),
      ...(m[4] ? { problem: m[4] } : {}),
    })
  }
  return children.length > 0 ? children : null
}

const NAMED_MAX = 3

/** "Started 1 child chat: Audit webhook retries", "Started 4 child chats: A, B, C and 1 more". */
export function hubStartSummary(children: readonly Pick<HubStartedChild, 'title'>[]): string {
  const n = children.length
  const named = children.slice(0, NAMED_MAX).map((c) => c.title)
  const more = n > NAMED_MAX ? ` and ${n - NAMED_MAX} more` : ''
  return `Started ${n} child chat${n === 1 ? '' : 's'}: ${named.join(', ')}${more}`
}

export function hubStartLinks(children: readonly HubStartedChild[]): ResultLink[] {
  return children.map((c) => ({ label: c.title, kind: 'chat', targetId: c.childId }))
}

// ─── Tool rows ──────────────────────────────────────────────────

/** Claude `mcp__switchboard__x`, OpenCode `switchboard_x`, Codex `switchboard:x`. */
const SWITCHBOARD_TOOL = /^(?:mcp__switchboard__|switchboard[_:])(\w+)$/

const QUEUED = /^Queued for the user's approval\b/

/**
 * The one line a `start_children` or `settle_children` row shows in place of
 * the raw result, or null for any other tool (and for a call still running).
 */
export function hubToolResultLine(toolName: string, output: string | undefined, isError = false): ResultLine | null {
  const tool = SWITCHBOARD_TOOL.exec(toolName)?.[1]
  if (tool !== 'start_children' && tool !== 'settle_children') return null
  if (output === undefined || output.trim() === '') return null
  if (QUEUED.test(output)) return { text: 'Waiting for your approval', links: [], failed: false }
  if (tool === 'start_children' && !isError) {
    const children = parseHubStartText(output)
    if (children) return { text: hubStartSummary(children), links: hubStartLinks(children), failed: false }
  }
  const first = userCopy(output).split('\n')[0] ?? ''
  return { text: first || (isError ? 'Refused' : 'Done'), links: [], failed: isError }
}
