/**
 * Small rules for reading and writing a chat's accounts on the machine the
 * chat runs on. A remote machine's account ids can repeat this Mac's
 * (`claude-code-default` exists on every machine), so anything cached or
 * stored per account names the machine as well.
 */
import { AppChannels } from '@shared/ipc-channels'

export const LOCAL_MACHINE = 'local'

export function isLocalMachine(machineId: string | null | undefined): boolean {
  return !machineId || machineId === LOCAL_MACHINE
}

/** Settings key of an account's last-known model list. This Mac keeps the
 *  key it always had; a remote machine's list is kept under its own key. */
export function modelsCacheKeyFor(
  machineId: string | null | undefined,
  agentType: string,
  instanceId: string | null | undefined,
): string {
  const machine = isLocalMachine(machineId) ? '' : `.@${machineId}`
  return `models.dynamic${machine}.${agentType}${instanceId ? `.${instanceId}` : ''}`
}

type InvokeOn = (machineId: string, channel: string, ...args: unknown[]) => Promise<unknown>

/** Write one setting on the machine that owns it (an account default must
 *  land where that account exists). */
export function setSettingOn(
  invokeOn: InvokeOn,
  localSet: ((key: string, value: string) => Promise<unknown>) | undefined,
  machineId: string | null | undefined,
  key: string,
  value: string,
): Promise<unknown> {
  if (isLocalMachine(machineId)) return localSet ? localSet(key, value) : Promise.resolve()
  return invokeOn(machineId as string, AppChannels.SETTINGS_SET, key, value)
}
