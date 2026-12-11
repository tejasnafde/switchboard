/**
 * `machine_routes`: the ordered ways to reach one machine. A paired laptop has
 * LAN, Tailscale and typed-address routes, each pinned to its certificate; an
 * SSH or IAP machine has one tunnel route that mirrors its own row (the
 * parameters stay on `machines`, so an older build still connects).
 */
import { randomUUID } from 'node:crypto'
import { getDb } from './database'
import {
  defaultRoutePriority,
  isRouteKind,
  type AnnouncedRoute,
  type MachineRoute,
  type RouteKind,
} from '@shared/machine-routes'
import type { Machine } from '@shared/machines'

interface RouteRow {
  id: string
  machine_id: string
  kind: string
  priority: number
  endpoint: string
  tls_fingerprint: string | null
  last_ok_at: number | null
  cooldown_until: number | null
}

function toRoute(r: RouteRow): MachineRoute | null {
  if (!isRouteKind(r.kind)) return null
  return {
    id: r.id,
    machineId: r.machine_id,
    kind: r.kind,
    priority: r.priority,
    endpoint: r.endpoint,
    tlsFingerprint: r.tls_fingerprint,
    lastOkAt: r.last_ok_at,
    cooldownUntil: r.cooldown_until,
  }
}

export function listRoutes(machineId: string): MachineRoute[] {
  const rows = getDb()
    .prepare('SELECT * FROM machine_routes WHERE machine_id = ? ORDER BY priority, id')
    .all(machineId) as RouteRow[]
  return rows.flatMap((r) => toRoute(r) ?? [])
}

export function listAllRoutes(): MachineRoute[] {
  const rows = getDb().prepare('SELECT * FROM machine_routes ORDER BY machine_id, priority, id').all() as RouteRow[]
  return rows.flatMap((r) => toRoute(r) ?? [])
}

/**
 * Store what a laptop announced. LAN and Tailscale routes follow the latest
 * announcement (an address the laptop no longer has is dropped); a typed
 * `direct-wss` address stays until the machine is removed. A kept route keeps
 * its last success and cooldown.
 */
export function replaceAnnouncedRoutes(
  machineId: string,
  announced: readonly AnnouncedRoute[],
  fingerprint: string,
  extra: readonly AnnouncedRoute[] = [],
): MachineRoute[] {
  const db = getDb()
  const existing = listRoutes(machineId)
  const wanted = [...announced, ...extra]
  const tx = db.transaction(() => {
    for (const route of existing) {
      if (route.kind !== 'lan' && route.kind !== 'tailscale') continue
      if (!announced.some((a) => a.url === route.endpoint)) {
        db.prepare('DELETE FROM machine_routes WHERE id = ?').run(route.id)
      }
    }
    for (const route of wanted) {
      const kept = existing.find((r) => r.endpoint === route.url && r.kind === route.kind)
      if (kept) {
        db.prepare('UPDATE machine_routes SET tls_fingerprint = ? WHERE id = ?').run(fingerprint, kept.id)
        continue
      }
      db.prepare(
        `INSERT INTO machine_routes (id, machine_id, kind, priority, endpoint, tls_fingerprint, last_ok_at, cooldown_until)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
      ).run(randomUUID(), machineId, route.kind, defaultRoutePriority(route.kind), route.url, fingerprint)
    }
  })
  tx()
  return listRoutes(machineId)
}

export function markRouteOk(id: string, nowMs: number): void {
  getDb().prepare('UPDATE machine_routes SET last_ok_at = ?, cooldown_until = NULL WHERE id = ?').run(nowMs, id)
}

export function setRouteCooldown(id: string, until: number | null): void {
  getDb().prepare('UPDATE machine_routes SET cooldown_until = ? WHERE id = ?').run(until, id)
}

export function deleteRoutesForMachine(machineId: string): void {
  getDb().prepare('DELETE FROM machine_routes WHERE machine_id = ?').run(machineId)
}

/** Keep the one tunnel route of an SSH or IAP machine equal to its row. */
export function syncTunnelRoute(machine: Machine): void {
  const db = getDb()
  const id = `${machine.id}:tunnel`
  if (machine.transportKind !== 'ssh' && machine.transportKind !== 'gcloud-iap') {
    db.prepare('DELETE FROM machine_routes WHERE id = ?').run(id)
    return
  }
  const kind: RouteKind = machine.transportKind
  const endpoint =
    kind === 'gcloud-iap'
      ? (machine.iapInstance ?? machine.sshAlias ?? machine.sshHost)
      : (machine.sshAlias ?? machine.sshHost)
  db.prepare(
    `INSERT INTO machine_routes (id, machine_id, kind, priority, endpoint, tls_fingerprint, last_ok_at, cooldown_until)
     VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL)
     ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, priority = excluded.priority, endpoint = excluded.endpoint`,
  ).run(id, machine.id, kind, defaultRoutePriority(kind), endpoint)
}
