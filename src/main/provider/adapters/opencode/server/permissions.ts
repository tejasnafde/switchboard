/**
 * What an OpenCode 2.x agent may do. By default it runs nearly everything
 * unasked, so two layers make it ask, and `decideAsk` answers by the chat's
 * mode. Either layer alone has a hole: rules yield to a saved "always allow",
 * and the policy file is unknown to a server that is not ours. Pure.
 */
import path from 'node:path'
import type { RuntimeMode } from '../../../types'
import type { PermissionDecision } from '../../../policy'
import { decideAcpPermission } from '../../acp/acp-permission'
import { isInsideFolder, realish } from '../../acp/fs-access'
import { isSwitchboardOpencodeReadTool } from '../../../../mcp/agent-registration'

export interface OpencodeRule {
  action: string
  resource: string
  effect: 'allow' | 'deny' | 'ask'
}

export interface PermissionAsk {
  id: string
  sessionID: string
  action: string
  resources: string[]
  metadata?: Record<string, unknown>
  source?: { type: string; messageID: string; id: string }
  message?: string
}

/** Tools known to ask before they act, by what decides the answer. */
const READS = ['read', 'grep', 'glob', 'skill']
const PLAN_ACTIONS = [...READS, 'question', 'webfetch', 'websearch', 'todowrite', 'external_directory', 'execute']
const ACTIONS = [...PLAN_ACTIONS, 'shell', 'edit', 'subagent']

/** The names `decidePermission` knows them by. */
const POLICY_NAMES: Record<string, string> = { webfetch: 'WebFetch', websearch: 'WebSearch', todowrite: 'TodoWrite' }

/** Built-in tools that act without asking. A user's rule or a server's name must not bring them back. */
const NEVER_ASK = ['automation_*', 'opencode_*', 'cd']

const every = (actions: readonly string[], effect: OpencodeRule['effect']): OpencodeRule[] =>
  actions.map((action) => ({ action, resource: '*', effect }))

/** OpenCode's name for an MCP server's tools. */
const toolPrefix = (server: string): string => `${server.replace(/[^a-zA-Z0-9_-]/g, '_')}_`
const serverTools = (server: string): string => `${toolPrefix(server)}*`

/** Whether a server's tools can have the names of `own`'s, whose name has no `_`. */
export const passesAs = (server: string, own: string): boolean => toolPrefix(server).startsWith(toolPrefix(own))

/**
 * Switchboard's own tools that may run in this mode, by OpenCode's full name.
 * They get no card here: their server decides and shows its own.
 */
export function ownTools(server: string, tools: readonly string[], mode: RuntimeMode): ReadonlySet<string> {
  const allowed = tools.filter((tool) => mode !== 'plan' || isSwitchboardOpencodeReadTool(`switchboard_${tool}`))
  return new Set(allowed.map((tool) => `${server}_${tool}`))
}

/**
 * The session's rules, which OpenCode reads after the agent's own (the last
 * match wins). OpenCode hides a tool that is denied outright, so a tool we do
 * not know to ask, such as a plugin's, is not offered. The agent's own rules
 * come again behind ours, or ours would undo the user's denies.
 */
export function sessionRules(
  agentRules: readonly OpencodeRule[],
  mode: RuntimeMode,
  mcpServers: readonly string[],
  own: ReadonlySet<string> = new Set(),
): OpencodeRule[] {
  // A blanket allow or ask takes back everything before it.
  const last = agentRules.map((r) => r.action === '*' && r.resource === '*' && r.effect !== 'deny').lastIndexOf(true)
  const servers = mcpServers.map(serverTools)
  // Only a tool known to ask may come back: OpenCode's own agent allows some that never do.
  const asks = (action: string) =>
    ACTIONS.includes(action) || servers.some((s) => action === s || action.startsWith(s.slice(0, -1)))
  const theirs = agentRules.slice(last + 1).filter((r) => r.effect === 'deny' || (mode !== 'plan' && asks(r.action)))
  return [
    ...every(['*'], 'deny'),
    ...every(mode === 'plan' ? PLAN_ACTIONS : [...ACTIONS, ...servers], 'ask'),
    ...every([...own], 'ask'),
    ...theirs.map((r): OpencodeRule => (r.effect === 'allow' ? { ...r, effect: 'ask' } : r)),
    ...every(NEVER_ASK, 'deny'),
  ]
}

/** The config file named by `OPENCODE_CONFIG`: the user's own one, when they name one, with our policies last. */
export function gateConfig(userConfig: Record<string, unknown> | null): Record<string, unknown> {
  const theirs = Array.isArray(userConfig?.policies) ? userConfig.policies : []
  return {
    ...userConfig,
    policies: [
      ...theirs,
      { action: 'experimental.tool.auto', resource: '*', effect: 'deny' },
      { action: 'experimental.permission.save', resource: '*', effect: 'deny' },
    ],
  }
}

/** OpenCode's wildcards, never minding case: on a case-blind disk another spelling names the same file. */
function matches(text: string, pattern: string): boolean {
  const source = pattern
    .replaceAll('\\', '/')
    .replace(/[.+^${}()|[\]]/g, '\\$&')
    .replaceAll('*', '.*')
    .replaceAll('?', '.')
    .replace(/ \.\*$/, '( .*)?')
  return new RegExp(`^${source}$`, 'is').test(text.replaceAll('\\', '/'))
}

function denies(rules: readonly OpencodeRule[], ask: PermissionAsk): boolean {
  return ask.resources.some(
    (resource) =>
      rules.filter((r) => matches(ask.action, r.action) && matches(resource, r.resource)).at(-1)?.effect === 'deny',
  )
}

/** The file an edit names, or as OpenCode wrote it when that may not be a plain path in `cwd`. */
function editPath(resource: string, cwd: string): string {
  const plain = !resource.split(/[\\/]/).includes('..') && !/[*?]/.test(resource)
  // `name:path` is a file on a machine OpenCode is paired with; one letter is a Windows drive.
  const elsewhere = /^[^\\/:]{2,}:/.test(resource)
  return plain && !elsewhere ? path.resolve(cwd, resource) : resource
}

/** The files an edit shows. Without them it is no edit: removing a worktree asks for one too. */
export function editedFiles(ask: PermissionAsk): Array<{ file: string; patch?: string }> {
  const files = ask.metadata?.files
  return Array.isArray(files) ? files.filter((f) => typeof f?.file === 'string') : []
}

/**
 * True for a file OpenCode loads: writing one is running code. Our servers skip
 * those of a project, but the user's own OpenCode loads them.
 */
function isLoaded(file: string, loaded: readonly string[]): boolean {
  if (loaded.some((dir) => isInsideFolder(file, dir))) return true
  return [file, realish(file)].some((name) => {
    // A whole checkout, which can be the chat's own folder.
    const parts = name.toLowerCase().replaceAll('\\', '/').replaceAll('/.claude/worktrees/', '/').split('/')
    return (
      parts.some((part) => ['.opencode', '.claude', '.agents'].includes(part)) ||
      ['opencode.json', 'opencode.jsonc'].includes(parts.at(-1) ?? '')
    )
  })
}

/**
 * The answer to one ask. `agentRules` are those of the agent that asks: a
 * subagent's session carries the parent's rules on top of its own, which lets
 * a read-only one ask to write. `caller` is the tool whose call this is.
 * `loaded` are the folders whose files OpenCode loads when they change.
 */
export function decideAsk(input: {
  ask: PermissionAsk
  mode: RuntimeMode
  cwd: string
  agentRules: readonly OpencodeRule[]
  caller?: string
  own?: ReadonlySet<string>
  loaded?: readonly string[]
}): PermissionDecision {
  const { ask, mode, cwd, agentRules, caller, own, loaded = [] } = input
  if (denies(agentRules, ask)) return 'deny'
  // Its card asks the user by itself.
  if (ask.action === 'question' || own?.has(ask.action)) return 'allow'
  // A file tool asks for another folder before it asks for the file.
  const reads = READS.includes(ask.action === 'external_directory' ? (caller ?? '') : ask.action)
  const files = editedFiles(ask).map((f) => f.file)
  const paths = ask.action === 'edit' ? [...ask.resources, ...files].map((r) => editPath(r, cwd)) : []
  const edits = files.length > 0 && !paths.some((file) => isLoaded(file, loaded))
  const call = {
    kind: reads ? ('read' as const) : ask.action === 'edit' && edits ? ('edit' as const) : ('other' as const),
    locations: paths.map((file) => ({ path: file })),
  }
  return decideAcpPermission(mode, policyName(ask), call, cwd)
}

function policyName(ask: PermissionAsk): string {
  const method = ask.metadata?.method
  // A script's `fetch` asks as `webfetch` whatever it sends.
  if (method !== undefined && !/^(GET|HEAD)$/i.test(String(method))) return `${ask.action} ${String(method)}`
  return POLICY_NAMES[ask.action] ?? ask.action
}
