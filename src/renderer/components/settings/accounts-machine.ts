/**
 * The machine Settings > Accounts manages. Every card, dialog and setting
 * under it reads and writes that machine's own accounts, so an account added
 * while a VM is chosen is saved on the VM, never on this Mac.
 */
import { createContext, useContext } from 'react'
import { AppChannels, ProviderChannels, ProviderInstanceChannels } from '@shared/ipc-channels'
import { LOCAL_MACHINE, isLocalMachine, setSettingOn } from '../../services/machine-accounts'
import type { AgentCliInfo } from '@shared/agent-cli'
import type { AgentProvider } from '@shared/types'
import { createRendererLogger } from '../../logger'

const log = createRendererLogger('settings:accounts-machine')

export interface AccountMachineOption {
  value: string
  label: string
}

/** This Mac first, then every remote that is connected now (only a connected
 *  machine can answer for its accounts). The chosen machine stays listed,
 *  marked offline, when it drops: the page keeps managing it and shows its
 *  error, so nothing meant for it is ever saved on this Mac instead. */
export function accountMachineOptions(
  remotes: ReadonlyArray<{ id: string; name: string }>,
  connections: Readonly<Record<string, string>>,
  chosen: string = LOCAL_MACHINE,
): AccountMachineOption[] {
  return [
    { value: LOCAL_MACHINE, label: 'This Mac' },
    ...remotes
      .filter((m) => connections[m.id] === 'connected' || m.id === chosen)
      .map((m) => ({ value: m.id, label: connections[m.id] === 'connected' ? m.name : `${m.name} (offline)` })),
  ]
}

export const AccountsMachineContext = createContext<string>(LOCAL_MACHINE)

export function useAccountsMachine(): string {
  return useContext(AccountsMachineContext)
}

/** Read one setting on the machine. */
export function getSettingOn(machineId: string, key: string): Promise<string | null> {
  return isLocalMachine(machineId)
    ? window.api.settings.get(key)
    : window.api.routing.invokeOn<string | null>(machineId, AppChannels.SETTINGS_GET, key)
}

/** Write one setting on the machine. */
export function writeSettingOn(machineId: string, key: string, value: string): Promise<unknown> {
  return setSettingOn(window.api.routing.invokeOn, window.api.settings.set, machineId, key, value)
}

/**
 * The agent CLI the machine's chats run. A server before 0.13 has no
 * `cli-info`; it answers null and the caller shows nothing.
 */
export async function cliInfoOn(machineId: string, kind: AgentProvider): Promise<AgentCliInfo | null> {
  if (isLocalMachine(machineId)) return window.api.providerInstances.cliInfo(kind)
  try {
    return await window.api.routing.invokeOn<AgentCliInfo>(machineId, ProviderInstanceChannels.CLI_INFO, kind)
  } catch (err) {
    log.warn(`cli-info on ${machineId} failed, older server?`, err)
    return null
  }
}

/** Create an account's credential folder on the machine. */
export function createOauthDirOn(machineId: string, dir: string) {
  return isLocalMachine(machineId)
    ? window.api.providerInstances.createOauthDir(dir)
    : window.api.routing.invokeOn<{ ok: boolean; path?: string; error?: string }>(
        machineId,
        ProviderInstanceChannels.CREATE_OAUTH_DIR,
        dir,
      )
}

/** Test an unsaved account on the machine it will be saved on. */
export function testDraftOn(machineId: string, draft: Parameters<typeof window.api.providerInstances.testDraft>[0]) {
  return isLocalMachine(machineId)
    ? window.api.providerInstances.testDraft(draft)
    : window.api.routing.invokeOn<{ ok: boolean; message: string }>(
        machineId,
        ProviderInstanceChannels.TEST_DRAFT,
        draft,
      )
}

/** Whether the agent's CLI is installed on the machine. */
export function isAvailableOn(machineId: string, provider: Parameters<typeof window.api.provider.isAvailable>[0]) {
  return isLocalMachine(machineId)
    ? window.api.provider.isAvailable(provider)
    : window.api.routing.invokeOn<boolean>(machineId, ProviderChannels.IS_AVAILABLE, provider)
}
