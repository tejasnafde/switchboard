import type { AlwaysOnOverride, ProjectIdentity } from './project-anchor'

/** How a remote is reached. `peer` is a paired laptop: direct pinned wss over
 *  its routes (`machine_routes`), no ssh. */
export type MachineTransportKind = 'ssh' | 'gcloud-iap' | 'peer'

/** A remote host the user has added: an SSH or IAP machine, or a paired
 *  laptop. The local machine is synthesized in the renderer and not stored,
 *  so every Machine row is a remote. */
export interface Machine {
  id: string
  name: string
  sshAlias: string | null
  sshHost: string
  sshUser: string | null
  sshPort: number
  /** Run remote work as this user via sudo (e.g. 'ubuntu'); null = the ssh login user. */
  remoteUser: string | null
  /** Connection launcher. `gcloud-iap` delegates SSH identity/key resolution to gcloud. */
  transportKind: MachineTransportKind
  /** The machine's own install id, when it told us (paired laptops). One
   *  machine reachable over several routes keeps one row. */
  installId?: string | null
  iapInstance: string | null
  iapProject: string | null
  iapZone: string | null
  /** Per-machine override for alwaysOn ('auto' | 'always-on' | 'may-sleep'), null = auto. */
  alwaysOnOverride?: AlwaysOnOverride | null
  /** Last alwaysOn reported by this machine's backend descriptor (null = not yet reported). */
  reportedAlwaysOn?: boolean | null
  sortOrder: number
  createdAt: number
  updatedAt: number
}

export interface MachineInput {
  id?: string
  name: string
  sshAlias?: string | null
  sshHost: string
  sshUser?: string | null
  sshPort?: number
  remoteUser?: string | null
  transportKind?: MachineTransportKind
  installId?: string | null
  iapInstance?: string | null
  iapProject?: string | null
  iapZone?: string | null
  alwaysOnOverride?: AlwaysOnOverride | null
  reportedAlwaysOn?: boolean | null
}

/** A host candidate parsed from ~/.ssh/config for the "Add machine" picker. */
export interface SshHost {
  alias: string
  hostName?: string
  user?: string
  port: number
}

/** A trimmed project + chat list, cached per remote so its tree can be browsed
 *  read-only while offline. Populated from the remote on connect (M4). */
export interface CachedProject {
  path: string
  name: string
  sessions: Array<{ id: string; title: string; agentType?: string | null; startedAt?: number }>
  identity?: ProjectIdentity
}

export interface MachineSnapshot {
  syncedAt: number
  projects: CachedProject[]
}

/**
 * A VM reachable through a `gcloud compute start-iap-tunnel` ProxyCommand in
 * ~/.ssh/config. Lets the mobile app offer IAP targets instead of making the
 * user retype project / zone / instance it could have discovered.
 */
export interface SshIapTarget {
  /** The Host alias as written in ssh config. */
  alias: string
  /** The GCE instance name (%h expansion). */
  instance: string
  project: string
  zone: string
}
