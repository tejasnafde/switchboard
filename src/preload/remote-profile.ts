/**
 * Which account a call routed to a remote machine names.
 *
 * Every machine keeps its own accounts, and the pickers of a remote chat list
 * that machine's own (`provider-instance-store`), so an id they send is one
 * the remote resolves itself. Chats started before that carry a desktop
 * profile id the remote does not know; for those the desktop still forwards
 * the profile's config-dir name, which the remote maps to `~/<name>`.
 */
import { ProviderInstanceChannels } from '@shared/ipc-channels'
import type { ProviderInstance } from '@shared/types'

export type InvokeOn = <T>(machineId: string, channel: string, ...args: unknown[]) => Promise<T>

export interface LegacyRemoteProfile {
  /** The desktop profile's config-dir name, or null when it has none. */
  configDir: string | null
  displayName?: string
}

/**
 * Null when nothing needs forwarding: a local call, no account picked (the
 * remote uses its own default), or an account the remote itself lists.
 * Otherwise the desktop profile's config-dir name and display name.
 */
export async function legacyRemoteProfile(
  invokeOn: InvokeOn,
  target: string,
  agentType: string,
  instanceId: string | null | undefined,
  onWarn: (message: string, err: unknown) => void = () => {},
): Promise<LegacyRemoteProfile | null> {
  if (target === 'local' || !instanceId) return null
  try {
    const own = await invokeOn<ProviderInstance[]>(target, ProviderInstanceChannels.LIST)
    if (own.some((inst) => inst.id === instanceId && inst.agentType === agentType)) return null
  } catch (err) {
    // Forwarding a local dir here could run the chat on this Mac's login dir
    // name for an id the remote also has (every `*-default`). Forward nothing:
    // the remote keeps a chat's stored forwarded dir, else its own account.
    onWarn(`account list of ${target} unreadable; forwarding no desktop profile for ${instanceId}`, err)
    return null
  }
  const configDir = await invokeOn<string | null>(
    'local',
    ProviderInstanceChannels.RESOLVE_OAUTH_DIR,
    agentType,
    instanceId,
  )
  let displayName: string | undefined
  try {
    const local = await invokeOn<ProviderInstance[]>('local', ProviderInstanceChannels.LIST)
    displayName = local.find((inst) => inst.id === instanceId)?.displayName
  } catch (err) {
    onWarn('local account list unreadable', err)
  }
  return { configDir, ...(displayName ? { displayName } : {}) }
}
