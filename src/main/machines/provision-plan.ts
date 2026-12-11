/**
 * Decide what provisioning a remote needs before we can run the backend on it,
 * from the ssh probe + the local server version. Pure - the orchestrator acts
 * on the action (archive install / launch) and surfaces the reason.
 */
import {
  compareServerVersions,
  serverArchiveTarget,
  type ServerArchiveArch,
  type ServerArchiveOs,
} from '@shared/server-archive'
import type { RemoteProbe } from './remote-probe'

export type ProvisionAction =
  | 'ready'
  | 'install'
  | 'upgrade'
  /** No server archive exists for this OS or CPU. Terminal: retrying cannot help. */
  | 'unsupported'
  /** The new server failed its start check and the remote was put back. Terminal until the user retries. */
  | 'rolled-back'

export interface ProvisionPlan {
  action: ProvisionAction
  reason: string
  /** The archive CPU to install; set for install and upgrade. */
  arch?: ServerArchiveArch
  /** The archive OS; set with arch. */
  os?: ServerArchiveOs
}

export function planProvision(probe: RemoteProbe, localVersion: string): ProvisionPlan {
  const target = serverArchiveTarget(probe.platform, probe.arch)
  const arch = target?.arch
  if (probe.server === localVersion) return { action: 'ready', reason: `server ${probe.server} up to date` }
  // A newer server was installed by a newer desktop. Replacing it with ours
  // would make two desktops undo each other's update on every connect, each
  // time ending the sessions running there.
  if (probe.server && (compareServerVersions(probe.server, localVersion) ?? 0) > 0) {
    return { action: 'ready', reason: `server ${probe.server} is newer than app ${localVersion}, not downgrading` }
  }
  if (!arch) {
    const what = probe.platform ? `${probe.platform}-${probe.arch ?? 'unknown'}` : 'an unknown OS'
    return {
      action: 'unsupported',
      reason: `no Switchboard server build for ${what} (Linux x64 and arm64, Windows x64)`,
    }
  }
  const os = target?.os
  if (!probe.server) return { action: 'install', reason: 'no switchboard-server installed', arch, os }
  return { action: 'upgrade', reason: `server ${probe.server} != app ${localVersion}`, arch, os }
}
