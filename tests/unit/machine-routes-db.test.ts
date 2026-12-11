/**
 * machine_routes on the real schema: existing SSH and IAP machines get one
 * tunnel route on upgrade (their own row unchanged), a paired laptop's
 * announced routes replace stale LAN addresses, and removing a machine takes
 * its routes with it.
 */
import { createMigratedDb } from './helpers/test-db'
import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}))

const { migrate } = await import('../../src/main/db/database')
const machines = await import('../../src/main/db/machines')
const routes = await import('../../src/main/db/machine-routes')

const FP = 'cd'.repeat(32)
let db: ReturnType<typeof createMigratedDb>

beforeEach(() => {
  db = createMigratedDb()
})

describe('upgrade from machines without routes', () => {
  it('gives every ssh and iap machine one tunnel route and leaves the row alone', () => {
    db.prepare(
      `INSERT INTO machines (id, name, ssh_alias, ssh_host, ssh_user, ssh_port, transport_kind, iap_instance, sort_order, created_at, updated_at)
       VALUES ('vm1', 'devbox', 'devbox', 'devbox.example', 'me', 22, 'ssh', NULL, 0, 1, 1),
              ('vm2', 'gce', NULL, 'gce-host', NULL, 22, 'gcloud-iap', 'instance-1', 1, 1, 1)`,
    ).run()
    migrate(db)
    migrate(db) // idempotent
    expect(routes.listRoutes('vm1')).toEqual([
      expect.objectContaining({ id: 'vm1:tunnel', kind: 'ssh', endpoint: 'devbox', tlsFingerprint: null }),
    ])
    expect(routes.listRoutes('vm2')).toEqual([
      expect.objectContaining({ id: 'vm2:tunnel', kind: 'gcloud-iap', endpoint: 'instance-1', priority: 50 }),
    ])
    const vm1 = machines.listMachines().find((m) => m.id === 'vm1')!
    expect(vm1).toMatchObject({ sshAlias: 'devbox', sshHost: 'devbox.example', transportKind: 'ssh', installId: null })
  })
})

describe('paired laptop routes', () => {
  it('stores announced routes, drops a stale LAN address, keeps a typed address', () => {
    const laptop = machines.createMachine(
      { name: 'Laptop A', sshHost: '192.168.1.5', transportKind: 'peer', installId: 'hub-aaaaaaaa-1111' },
      1,
    )
    expect(routes.listRoutes(laptop.id)).toEqual([])
    expect(machines.findMachineByInstallId('hub-aaaaaaaa-1111')?.id).toBe(laptop.id)

    routes.replaceAnnouncedRoutes(
      laptop.id,
      [
        { kind: 'lan', url: 'wss://192.168.1.5:8765' },
        { kind: 'tailscale', url: 'wss://100.90.1.2:8765' },
      ],
      FP,
      [{ kind: 'direct-wss', url: 'wss://laptop-a.example:8765' }],
    )
    const lan = routes.listRoutes(laptop.id).find((r) => r.kind === 'lan')!
    routes.markRouteOk(lan.id, 50)

    routes.replaceAnnouncedRoutes(laptop.id, [{ kind: 'tailscale', url: 'wss://100.90.1.2:8765' }], FP)
    expect(routes.listRoutes(laptop.id).map((r) => [r.kind, r.endpoint])).toEqual([
      ['tailscale', 'wss://100.90.1.2:8765'],
      ['direct-wss', 'wss://laptop-a.example:8765'],
    ])
    expect(routes.listRoutes(laptop.id).every((r) => r.tlsFingerprint === FP)).toBe(true)
  })

  it('keeps a route cooldown and clears it on success', () => {
    const laptop = machines.createMachine({ name: 'L', sshHost: 'x', transportKind: 'peer' }, 1)
    routes.replaceAnnouncedRoutes(laptop.id, [{ kind: 'lan', url: 'wss://10.0.0.2:8765' }], FP)
    const [lan] = routes.listRoutes(laptop.id)
    routes.setRouteCooldown(lan.id, 999)
    expect(routes.listRoutes(laptop.id)[0].cooldownUntil).toBe(999)
    routes.markRouteOk(lan.id, 1000)
    expect(routes.listRoutes(laptop.id)[0]).toMatchObject({ cooldownUntil: null, lastOkAt: 1000 })
  })

  it('removes routes with the machine', () => {
    const laptop = machines.createMachine({ name: 'L', sshHost: 'x', transportKind: 'peer' }, 1)
    routes.replaceAnnouncedRoutes(laptop.id, [{ kind: 'lan', url: 'wss://10.0.0.2:8765' }], FP)
    machines.deleteMachine(laptop.id)
    expect(routes.listAllRoutes()).toEqual([])
  })

  it('keeps the tunnel route equal to an ssh machine row', () => {
    const vm = machines.createMachine({ name: 'vm', sshHost: 'vm.example', sshAlias: 'vm' }, 1)
    expect(routes.listRoutes(vm.id)).toEqual([expect.objectContaining({ kind: 'ssh', endpoint: 'vm' })])
    machines.updateMachine(vm.id, { sshAlias: 'vm2' }, 2)
    expect(routes.listRoutes(vm.id)).toEqual([expect.objectContaining({ kind: 'ssh', endpoint: 'vm2' })])
  })
})
