/**
 * How each agent is told about the Switchboard MCP server, and how each one
 * names our tools when it asks about them. Pure, so every adapter's
 * registration and its no-second-prompt rule are tested without a CLI.
 *
 * - Claude: the SDK's `mcpServers` option; tools are `mcp__switchboard__<tool>`.
 * - Codex: `-c mcp_servers.switchboard.*` overrides on `codex app-server`, one
 *   process per chat, so the token is per chat too. It confirms a non-read-only
 *   tool with an empty-form `mcpServer/elicitation/request` naming the server.
 * - OpenCode: the ACP `session/new` `mcpServers` list; tools are `switchboard_<tool>`.
 */
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk'
import { SWITCHBOARD_MCP_SERVER_NAME, type SwitchboardMcpLaunch } from './switchboard-mcp-server'
import { PEER_LIST_TOOL_NAME, PEER_SEND_TOOL_NAME } from '../provider/peer-tools'
import {
  PR_COMMENT_TOOL,
  PR_CONVERSATIONS_TOOL,
  PR_CREATE_TOOL,
  PR_DIFF_TOOL,
  PR_RERUN_TOOL,
  PR_REPLY_TOOL,
  PR_RESOLVE_TOOL,
  PR_REVIEW_TOOL,
  PR_STATUS_TOOL,
} from './pr-tools'
import { PR_LINK_TOOL, PR_LIST_LINKS_TOOL, PR_UNLINK_TOOL } from './pr-link-tools'
import { WITHDRAW_APPROVAL_TOOL } from './approval-mcp-tools'
import { SECRETS_DIR_ENV } from '@shared/agent-secret-request'

/**
 * Codex gives up on an MCP call after 60 seconds by default. No call waits on
 * a person any more (a card is queued and the tool returns), but a create in
 * full access runs several host calls with no card, each allowed 30 seconds,
 * so the default could still cut one off and leave the agent unsure whether
 * the pull request was opened.
 */
export const CODEX_SWITCHBOARD_TOOL_TIMEOUT_SEC = 180

/** A TOML basic string. JSON's escapes are a subset TOML accepts. */
function tomlString(value: string): string {
  return JSON.stringify(value)
}

export function codexSwitchboardMcpArgs(launch: SwitchboardMcpLaunch): string[] {
  const key = `mcp_servers.${SWITCHBOARD_MCP_SERVER_NAME}`
  const env = Object.entries(launch.env)
    .map(([k, v]) => `${k}=${tomlString(v)}`)
    .join(',')
  return [
    '-c',
    `${key}.command=${tomlString(launch.command)}`,
    '-c',
    `${key}.args=[${launch.args.map(tomlString).join(',')}]`,
    '-c',
    `${key}.env={${env}}`,
    '-c',
    `${key}.tool_timeout_sec=${CODEX_SWITCHBOARD_TOOL_TIMEOUT_SEC}`,
  ]
}

/**
 * Codex drops every variable whose name holds KEY, SECRET or TOKEN from the
 * env of the commands it runs (`shell_environment_policy`'s default
 * excludes), so `SWITCHBOARD_SECRETS_DIR` would never reach them. `set` adds
 * it back after the excludes. It holds a folder path, never a value.
 */
export function codexSecretsDirArgs(dir: string | undefined): string[] {
  if (!dir) return []
  return ['-c', `shell_environment_policy.set.${SECRETS_DIR_ENV}=${tomlString(dir)}`]
}

/** Codex's yes/no confirm for one of OUR tools: accepted, because the server shows the real card. */
export function isSwitchboardCodexElicitation(params: unknown): boolean {
  return (params as { serverName?: unknown } | null)?.serverName === SWITCHBOARD_MCP_SERVER_NAME
}

export interface AcpStdioMcpServer {
  name: string
  command: string
  args: string[]
  env: Array<{ name: string; value: string }>
}

export function acpSwitchboardMcpServer(launch: SwitchboardMcpLaunch): AcpStdioMcpServer {
  return {
    name: SWITCHBOARD_MCP_SERVER_NAME,
    command: launch.command,
    args: launch.args,
    env: Object.entries(launch.env).map(([name, value]) => ({ name, value })),
  }
}

/**
 * Each server name once, the first kept. An ACP agent may also start the
 * servers in its own config, and one given twice under a name starts twice,
 * which Antigravity refuses as a tool name conflict.
 */
export function uniqueAcpMcpServers<T extends { name: string }>(servers: readonly T[]): T[] {
  const seen = new Set<string>()
  return servers.filter((server) => !seen.has(server.name) && Boolean(seen.add(server.name)))
}

/** OpenCode's name for one of our tools, as a permission request carries it. */
const SWITCHBOARD_BASE_TOOL_NAMES: readonly string[] = [
  PR_STATUS_TOOL,
  PR_CONVERSATIONS_TOOL,
  PR_DIFF_TOOL,
  PR_REPLY_TOOL,
  PR_RESOLVE_TOOL,
  PR_RERUN_TOOL,
  PR_COMMENT_TOOL,
  PR_REVIEW_TOOL,
  PR_CREATE_TOOL,
  PR_LINK_TOOL,
  PR_UNLINK_TOOL,
  PR_LIST_LINKS_TOOL,
  PEER_LIST_TOOL_NAME,
  PEER_SEND_TOOL_NAME,
  WITHDRAW_APPROVAL_TOOL,
]

const SWITCHBOARD_BASE_TOOL_SET = new Set(SWITCHBOARD_BASE_TOOL_NAMES)

/**
 * Our tools exactly as OpenCode names them (`<server>_<tool>`). Exact names, not
 * a `switchboard_` prefix: a user server named `switchboard_x` has tools that
 * start with the same prefix and must still ask.
 */
export const SWITCHBOARD_OPENCODE_TOOLS: readonly string[] = SWITCHBOARD_BASE_TOOL_NAMES.map(
  (tool) => `${SWITCHBOARD_MCP_SERVER_NAME}_${tool}`,
)

const SWITCHBOARD_OPENCODE_TOOL_SET = new Set(SWITCHBOARD_OPENCODE_TOOLS)

/** Claude's exact rule: any tool on our registered `switchboard` MCP server (`mcp__switchboard__*`). */
const CLAUDE_SWITCHBOARD_PREFIX = `mcp__${SWITCHBOARD_MCP_SERVER_NAME}__`

export function isSwitchboardClaudeTool(toolName: string): boolean {
  return toolName.startsWith(CLAUDE_SWITCHBOARD_PREFIX)
}

const DISALLOWED_ACP_MCP_KINDS = new Set(['execute', 'edit', 'delete', 'move'])
const ANTIGRAVITY_MCP_TITLE_RE = /^Run mcp_switchboard_([A-Za-z0-9_]+)\??$/
const ANTIGRAVITY_PROXIED_MCP_TITLE_RE = /^MCP Tool ([A-Za-z0-9_]+)\??$/
const CLAUDE_ACP_TITLE_RE = /^(?:Run )?mcp__switchboard__([A-Za-z0-9_]+)\??$/

/**
 * True when an ACP `session/request_permission` request is for a tool on our
 * registered Switchboard MCP server and may be allowed without a second card
 * (the Switchboard MCP server enforces plan mode and opens its own card).
 * Never matches other MCP servers, shell commands, or built-in mutating kinds.
 */
export function isSwitchboardAcpPermissionRequest(
  req: RequestPermissionRequest,
  registeredToolNames?: ReadonlySet<string> | null,
): boolean {
  const tc = req.toolCall as { title?: string | null; kind?: string | null; rawInput?: unknown; name?: unknown }
  if (tc.kind && DISALLOWED_ACP_MCP_KINDS.has(tc.kind)) return false
  const rawInput =
    typeof tc.rawInput === 'object' && tc.rawInput !== null ? (tc.rawInput as Record<string, unknown>) : null
  if (typeof rawInput?.CommandLine === 'string' || typeof rawInput?.command === 'string') return false

  const allowedTool = (tool: string): boolean =>
    registeredToolNames ? registeredToolNames.has(tool) : SWITCHBOARD_BASE_TOOL_SET.has(tool)
  const title = tc.title?.trim() ?? ''
  const rawName = typeof tc.name === 'string' ? tc.name.trim() : ''

  // Proxied `call_mcp_tool`: rawInput names both the server and the tool.
  const proxied = ANTIGRAVITY_PROXIED_MCP_TITLE_RE.exec(title)?.[1]
  if (proxied) {
    return rawInput?.ServerName === SWITCHBOARD_MCP_SERVER_NAME && rawInput.ToolName === proxied && allowedTool(proxied)
  }

  // Exact Claude convention (`mcp__switchboard__<tool>`).
  const claudeFromTitle = CLAUDE_ACP_TITLE_RE.exec(title)?.[1]
  if (claudeFromTitle) {
    return !registeredToolNames || registeredToolNames.has(claudeFromTitle)
  }
  if (!title && isSwitchboardClaudeTool(rawName)) {
    const tool = rawName.slice(CLAUDE_SWITCHBOARD_PREFIX.length)
    return tool.length > 0 && (!registeredToolNames || registeredToolNames.has(tool))
  }

  // Antigravity direct MCP call (`Run mcp_switchboard_<tool>`). Single underscore
  // could collide with a user server named `switchboard_x`, so the tool name must
  // match an exact tool registered on our server.
  const agyFromTitle = ANTIGRAVITY_MCP_TITLE_RE.exec(title)?.[1]
  if (agyFromTitle) return allowedTool(agyFromTitle)
  if (!title && rawName.startsWith(`mcp_${SWITCHBOARD_MCP_SERVER_NAME}_`)) {
    const tool = rawName.slice(`mcp_${SWITCHBOARD_MCP_SERVER_NAME}_`.length)
    return allowedTool(tool)
  }
  return false
}

/** Our tools plan mode allows: the reads, and withdrawing a card, which only takes a write back. */
const SWITCHBOARD_OPENCODE_READ_TOOLS = new Set(
  [
    PR_STATUS_TOOL,
    PR_CONVERSATIONS_TOOL,
    PR_DIFF_TOOL,
    PR_LIST_LINKS_TOOL,
    PEER_LIST_TOOL_NAME,
    WITHDRAW_APPROVAL_TOOL,
  ].map((tool) => `${SWITCHBOARD_MCP_SERVER_NAME}_${tool}`),
)

export function isSwitchboardOpencodeReadTool(toolName: string): boolean {
  return SWITCHBOARD_OPENCODE_READ_TOOLS.has(toolName)
}

export function isSwitchboardOpencodeTool(toolName: string): boolean {
  return SWITCHBOARD_OPENCODE_TOOL_SET.has(toolName)
}
