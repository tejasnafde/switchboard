/**
 * Switchboard runs the agent CLIs the user installed and ships none of its
 * own. What a backend found for one agent (`provider-instances:cli-info`) and
 * how to install a missing one.
 */
import { GENERIC_ACP_AGENT_INSTALL } from './acp-agents'
import { agentLabel, type AgentProvider } from './types'

export interface AgentCliInfo {
  installed: boolean
  /** The copy chats run, when installed. */
  path?: string
  /** Its `--version`, when it printed one. */
  version?: string
}

const INSTALL: Partial<Record<AgentProvider, string>> = {
  'claude-code': 'npm install -g @anthropic-ai/claude-code',
  codex: 'npm install -g @openai/codex',
  opencode: 'npm install -g opencode-ai',
  ...GENERIC_ACP_AGENT_INSTALL,
}

/** The official install command for the agent's CLI, or null for a local command. */
export function installCommand(kind: AgentProvider): string | null {
  return INSTALL[kind] ?? null
}

/** One plain line for a missing CLI, `where` naming the machine ("this Mac", a VM). */
export function notInstalledText(kind: AgentProvider, where = 'this machine'): string {
  const cmd = installCommand(kind)
  return `${agentLabel(kind)} is not installed on ${where}.${cmd ? ` Install it with: ${cmd}` : ''}`
}

/** The muted line Settings > Accounts shows for an installed CLI. */
export function installedText(kind: AgentProvider, info: AgentCliInfo): string {
  return `${agentLabel(kind)}${info.version ? ` ${info.version}` : ''}${info.path ? ` at ${info.path}` : ''}`
}
