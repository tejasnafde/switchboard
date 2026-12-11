/**
 * Machines registry: the remote (SSH) hosts the user has added. The local
 * machine is synthesized by the renderer and pinned first, so only remotes are
 * stored here. Drag-reorder maps to sort_order.
 */
import { randomUUID } from 'node:crypto'
import { getDb } from './database'
import type { Machine, MachineInput, MachineSnapshot } from '@shared/machines'
import { isAlwaysOnOverride, type AlwaysOnOverride } from '@shared/project-anchor'
import { createMainLogger } from '../logger'
import { parseErrorKind } from './parse-error'
import { deleteProjectLinksForMachine } from './project-links'
import { deleteRoutesForMachine, syncTunnelRoute } from './machine-routes'

const log = createMainLogger('db:machines')

export type { Machine, MachineInput }

interface DbRow {
  id: string
  name: string
  ssh_alias: string | null
  ssh_host: string
  ssh_user: string | null
  ssh_port: number
  remote_user: string | null
  transport_kind: 'ssh' | 'gcloud-iap' | 'peer'
  install_id?: string | null
  iap_instance: string | null
  iap_project: string | null
  iap_zone: string | null
  always_on_override?: string | null
  reported_always_on?: number | null
  sort_order: number
  created_at: number
  updated_at: number
}

function toOverride(value: string | null | undefined): AlwaysOnOverride | null {
  return isAlwaysOnOverride(value) ? value : null
}

function toRow(r: DbRow): Machine {
  return {
    id: r.id,
    name: r.name,
    sshAlias: r.ssh_alias,
    sshHost: r.ssh_host,
    sshUser: r.ssh_user,
    sshPort: r.ssh_port,
    remoteUser: r.remote_user,
    transportKind: r.transport_kind ?? 'ssh',
    installId: r.install_id ?? null,
    iapInstance: r.iap_instance ?? null,
    iapProject: r.iap_project ?? null,
    iapZone: r.iap_zone ?? null,
    alwaysOnOverride: toOverride(r.always_on_override),
    reportedAlwaysOn: r.reported_always_on === 1 ? true : r.reported_always_on === 0 ? false : null,
    sortOrder: r.sort_order,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export function listMachines(): Machine[] {
  const rows = getDb().prepare('SELECT * FROM machines ORDER BY sort_order, created_at').all() as DbRow[]
  return rows.map(toRow)
}

export function createMachine(input: MachineInput, now: number): Machine {
  const id = input.id ?? randomUUID()
  const nextOrder =
    (getDb().prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM machines').get() as { m: number }).m + 1
  getDb()
    .prepare(
      `INSERT INTO machines (id, name, ssh_alias, ssh_host, ssh_user, ssh_port, remote_user,
       transport_kind, install_id, iap_instance, iap_project, iap_zone, always_on_override, reported_always_on,
       sort_order, created_at, updated_at)
       VALUES (@id, @name, @sshAlias, @sshHost, @sshUser, @sshPort, @remoteUser,
       @transportKind, @installId, @iapInstance, @iapProject, @iapZone, @alwaysOnOverride, @reportedAlwaysOn,
       @sortOrder, @createdAt, @updatedAt)`,
    )
    .run({
      id,
      name: input.name,
      sshAlias: input.sshAlias ?? null,
      sshHost: input.sshHost,
      sshUser: input.sshUser ?? null,
      sshPort: input.sshPort ?? 22,
      remoteUser: input.remoteUser ?? null,
      transportKind: input.transportKind ?? 'ssh',
      installId: input.installId ?? null,
      iapInstance: input.iapInstance ?? null,
      iapProject: input.iapProject ?? null,
      iapZone: input.iapZone ?? null,
      alwaysOnOverride: toOverride(input.alwaysOnOverride),
      reportedAlwaysOn: input.reportedAlwaysOn === true ? 1 : input.reportedAlwaysOn === false ? 0 : null,
      sortOrder: nextOrder,
      createdAt: now,
      updatedAt: now,
    })
  const created = toRow(getDb().prepare('SELECT * FROM machines WHERE id = ?').get(id) as DbRow)
  syncTunnelRoute(created)
  return created
}

/** The machine row a paired laptop already has, found by its install id. */
export function findMachineByInstallId(installId: string): Machine | null {
  const row = getDb().prepare('SELECT * FROM machines WHERE install_id = ? LIMIT 1').get(installId) as DbRow | undefined
  return row ? toRow(row) : null
}

export function updateMachine(id: string, patch: Partial<MachineInput>, now: number): Machine | null {
  const existing = getDb().prepare('SELECT * FROM machines WHERE id = ?').get(id) as DbRow | undefined
  if (!existing) return null
  const merged = { ...toRow(existing) }
  if (patch.name !== undefined) merged.name = patch.name
  if (patch.sshAlias !== undefined) merged.sshAlias = patch.sshAlias
  if (patch.sshHost !== undefined) merged.sshHost = patch.sshHost
  if (patch.sshUser !== undefined) merged.sshUser = patch.sshUser
  if (patch.sshPort !== undefined) merged.sshPort = patch.sshPort
  if (patch.remoteUser !== undefined) merged.remoteUser = patch.remoteUser
  if (patch.transportKind !== undefined) merged.transportKind = patch.transportKind
  if (patch.installId !== undefined) merged.installId = patch.installId
  if (patch.iapInstance !== undefined) merged.iapInstance = patch.iapInstance
  if (patch.iapProject !== undefined) merged.iapProject = patch.iapProject
  if (patch.iapZone !== undefined) merged.iapZone = patch.iapZone
  if (patch.alwaysOnOverride !== undefined) merged.alwaysOnOverride = toOverride(patch.alwaysOnOverride)
  if (patch.reportedAlwaysOn !== undefined) merged.reportedAlwaysOn = patch.reportedAlwaysOn
  getDb()
    .prepare(
      `UPDATE machines SET name=@name, ssh_alias=@sshAlias, ssh_host=@sshHost,
       ssh_user=@sshUser, ssh_port=@sshPort, remote_user=@remoteUser,
       transport_kind=@transportKind, install_id=@installId, iap_instance=@iapInstance, iap_project=@iapProject,
       iap_zone=@iapZone, always_on_override=@alwaysOnOverride, reported_always_on=@reportedAlwaysOn,
       updated_at=@updatedAt WHERE id=@id`,
    )
    .run({
      id,
      name: merged.name,
      sshAlias: merged.sshAlias,
      sshHost: merged.sshHost,
      sshUser: merged.sshUser,
      sshPort: merged.sshPort,
      remoteUser: merged.remoteUser,
      transportKind: merged.transportKind,
      installId: merged.installId ?? null,
      iapInstance: merged.iapInstance,
      iapProject: merged.iapProject,
      iapZone: merged.iapZone,
      alwaysOnOverride: merged.alwaysOnOverride ?? null,
      reportedAlwaysOn: merged.reportedAlwaysOn === true ? 1 : merged.reportedAlwaysOn === false ? 0 : null,
      updatedAt: now,
    })
  const updated = toRow(getDb().prepare('SELECT * FROM machines WHERE id = ?').get(id) as DbRow)
  syncTunnelRoute(updated)
  return updated
}

export function deleteMachine(id: string): void {
  const db = getDb()
  deleteRoutesForMachine(id)
  db.prepare('DELETE FROM machines WHERE id = ?').run(id)
  // No FK on machine_snapshots - clean it up explicitly so a deleted machine
  // doesn't leave an orphaned snapshot row behind.
  db.prepare('DELETE FROM machine_snapshots WHERE machine_id = ?').run(id)
  deleteProjectLinksForMachine(id)
}

export function reorderMachines(ids: string[], now: number): void {
  const stmt = getDb().prepare('UPDATE machines SET sort_order = ?, updated_at = ? WHERE id = ?')
  const tx = getDb().transaction((ordered: string[]) => {
    ordered.forEach((id, i) => stmt.run(i, now, id))
  })
  tx(ids)
}

// ─── Offline snapshots (cached remote tree, populated on connect) ────

export function saveMachineSnapshot(machineId: string, snapshot: MachineSnapshot): void {
  getDb()
    .prepare(
      `INSERT INTO machine_snapshots (machine_id, data, synced_at) VALUES (?, ?, ?)
       ON CONFLICT(machine_id) DO UPDATE SET data = excluded.data, synced_at = excluded.synced_at`,
    )
    .run(machineId, JSON.stringify(snapshot.projects), snapshot.syncedAt)
}

/** When the machine's tree was last synced (on its last connect), or null. */
export function getMachineSnapshotSyncedAt(machineId: string): number | null {
  const row = getDb().prepare('SELECT synced_at FROM machine_snapshots WHERE machine_id = ?').get(machineId) as
    | { synced_at: number }
    | undefined
  return row?.synced_at ?? null
}

export function getMachineSnapshots(): Record<string, MachineSnapshot> {
  const rows = getDb().prepare('SELECT machine_id, data, synced_at FROM machine_snapshots').all() as Array<{
    machine_id: string
    data: string
    synced_at: number
  }>
  const out: Record<string, MachineSnapshot> = {}
  for (const r of rows) {
    try {
      out[r.machine_id] = { syncedAt: r.synced_at, projects: JSON.parse(r.data) }
    } catch (err) {
      log.warn('skipping corrupt machine snapshot row', { machineId: r.machine_id, error: parseErrorKind(err) })
    }
  }
  return out
}
