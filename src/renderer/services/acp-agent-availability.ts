/**
 * Which generic ACP agents (Gemini CLI, Mistral Vibe, Cline, Copilot,
 * Antigravity) are installed on a given backend machine. An agent whose CLI
 * is missing on that machine is not offered in the provider picker or in
 * Settings > Accounts.
 */
import { useEffect, useState } from 'react'
import { BUILT_IN_ACP_AGENTS, isGenericAcpAgent, type GenericAcpAgent } from '@shared/acp-agents'
import { defaultInstanceId, type AgentType } from '@shared/types'
import { createRendererLogger } from '../logger'

const log = createRendererLogger('service:acp-agents')

const EMPTY_SET: ReadonlySet<string> = new Set()
const installedByMachine = new Map<string, ReadonlySet<string>>()
const probeSeqByMachine = new Map<string, number>()

/** Last probed installed ACP agent set for `machineId` (empty before the first probe). */
export function cachedInstalledAcpAgents(machineId = 'local'): ReadonlySet<string> {
  return installedByMachine.get(machineId) ?? EMPTY_SET
}

/**
 * The agent types to offer, in order: every built-in agent, and a generic
 * ACP agent only when it is installed or is in `keep` (the chat's own agent,
 * or one the user already made an account for).
 */
export function offeredAgentTypes<T extends AgentType>(
  all: readonly T[],
  installedAgents: ReadonlySet<string>,
  keep: ReadonlySet<string> = new Set(),
): T[] {
  return all.filter((type) => !isGenericAcpAgent(type) || installedAgents.has(type) || keep.has(type))
}

/**
 * The enabled accounts of the agents Settings > Accounts offers: every account
 * of a built-in agent, and a generic ACP agent's only when its CLI is installed
 * or the user made an account beyond the seeded default.
 */
export function offeredAccounts<T extends { id: string; agentType: AgentType; enabled: boolean }>(
  instances: readonly T[],
  installedAgents: ReadonlySet<string>,
): T[] {
  const added = new Set(instances.filter((i) => i.id !== defaultInstanceId(i.agentType)).map((i) => i.agentType))
  return instances.filter(
    (i) => i.enabled && (!isGenericAcpAgent(i.agentType) || installedAgents.has(i.agentType) || added.has(i.agentType)),
  )
}

/**
 * Asks the backend for `machineId` about every generic ACP agent with a fixed
 * binary (a local command is offered by its accounts alone); a failed answer
 * counts as not installed.
 */
export async function probeInstalledAcpAgents(
  isAvailable: (agent: GenericAcpAgent) => Promise<boolean>,
  machineId = 'local',
): Promise<ReadonlySet<string>> {
  const seq = (probeSeqByMachine.get(machineId) ?? 0) + 1
  probeSeqByMachine.set(machineId, seq)
  const answers = await Promise.all(
    BUILT_IN_ACP_AGENTS.map(async (agent) => {
      try {
        return (await isAvailable(agent)) ? agent : null
      } catch (err) {
        log.warn(`availability check for ${agent} on ${machineId} failed`, err)
        return null
      }
    }),
  )
  const result: ReadonlySet<string> = new Set(answers.filter((agent) => agent !== null))
  // An older probe finishing late must not replace a newer answer.
  if (probeSeqByMachine.get(machineId) === seq) installedByMachine.set(machineId, result)
  return result
}

/** The installed generic ACP agents for `machineId`, re-checked each time `active` turns true or `machineId` changes. */
export function useInstalledAcpAgents(active = true, machineId = 'local'): ReadonlySet<string> {
  const [agents, setAgents] = useState<ReadonlySet<string>>(() => cachedInstalledAcpAgents(machineId))
  useEffect(() => {
    setAgents(cachedInstalledAcpAgents(machineId))
    if (!active) return
    let current = true
    void probeInstalledAcpAgents((agent) => window.api.provider.isAvailable(agent, machineId), machineId).then(
      (result) => {
        if (current) setAgents(result)
      },
    )
    return () => {
      current = false
    }
  }, [active, machineId])
  return agents
}

export function _resetInstalledAcpAgentsForTests(): void {
  installedByMachine.clear()
  probeSeqByMachine.clear()
}
