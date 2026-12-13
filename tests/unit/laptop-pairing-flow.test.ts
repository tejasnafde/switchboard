/**
 * The laptop pairing flow on one side, with the other laptop faked: the card,
 * joining by link and by typed code, refusing a different certificate,
 * pairing back once for the install that paired, and removal on either side.
 */
import { createMigratedDb } from './helpers/test-db'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}))

const tracked = vi.hoisted(() => [] as Array<[string, Record<string, unknown>]>)
vi.mock('../../src/main/analytics', () => ({
  trackAnalyticsEvent: (event: string, properties: Record<string, unknown> = {}) => tracked.push([event, properties]),
}))

const pairing = await import('../../src/main/machines/laptop-pairing')
const sessions = await import('../../src/main/backend/device-sessions')
const { listMachines } = await import('../../src/main/db/machines')
const { listRoutes } = await import('../../src/main/db/machine-routes')
const { withBackendRequestContext } = await import('../../src/main/backend/request-context')
const { parseLaptopPairingLink, buildLaptopPairingLink } = await import('../../src/shared/machine-routes')

const FP_A = 'aa'.repeat(32)
const FP_B = 'bb'.repeat(32)
const SELF = { installId: 'hub-bbbbbbbb-0001', name: 'Laptop B', platform: 'macos' as const }
const A_DESCRIPTION = {
  installId: 'hub-aaaaaaaa-0001',
  label: 'Laptop A',
  alwaysOn: false,
  tlsFingerprint: FP_A,
  routes: [
    { kind: 'lan', url: 'wss://192.168.1.5:8765' },
    { kind: 'tailscale', url: 'wss://100.90.1.2:8765' },
  ],
}

interface Fake {
  deps: Parameters<typeof pairing.joinLaptop>[0]
  tokens: Map<string, string>
  connected: string[]
  forgotten: string[]
  invoked: Array<{ channel: string; args: unknown[] }>
  openPeer: ReturnType<typeof vi.fn>
}

function fake(over: { endpointOn?: boolean; openError?: { code: string } } = {}): Fake {
  const tokens = new Map<string, string>()
  const connected: string[] = []
  const forgotten: string[] = []
  const invoked: Fake['invoked'] = []
  const openPeer = vi.fn(async () => {
    if (over.openError) throw Object.assign(new Error('x'), over.openError)
    return {
      session: 'session-on-a',
      scopes: ['chat', 'move', 'terminal'],
      client: {
        invoke: async (channel: string, args: unknown[] = []) => {
          invoked.push({ channel, args })
          if (channel === 'machines:describe-routes') return A_DESCRIPTION
          return { ok: true }
        },
        close: () => {},
      },
    }
  })
  return {
    tokens,
    connected,
    forgotten,
    invoked,
    openPeer,
    deps: {
      endpoint: () =>
        over.endpointOn === false
          ? { listening: false, port: null, reason: 'not enabled' }
          : { listening: true, port: 8765, reason: null, fingerprint: FP_B },
      self: () => ({ identity: SELF, label: 'Laptop B', alwaysOn: false }),
      interfaces: () => ({ en0: [{ address: '192.168.1.9', family: 'IPv4', internal: false }] }),
      openPeer,
      observeFingerprint: async () => FP_A,
      keychainReady: () => true,
      saveToken: (id, token) => tokens.set(id, token),
      loadToken: (id) => tokens.get(id) ?? null,
      deleteToken: (id) => tokens.delete(id),
      connect: (id) => connected.push(id),
      forget: async (id) => {
        forgotten.push(id)
      },
    },
  }
}

beforeEach(() => {
  createMigratedDb()
})

describe('the pairing card', () => {
  it('needs the endpoint on', () => {
    expect(() => pairing.createLaptopPairingCard(fake({ endpointOn: false }).deps, {})).toThrow(/Turn on connections/)
  })

  it('carries the routes, the pin, both codes and the default scopes', () => {
    const card = pairing.createLaptopPairingCard(fake().deps, {})
    expect(card.scopes).toEqual(['chat', 'move', 'terminal'])
    expect(card.mutual).toBe(true)
    expect(card.fingerprintCheck).toBe('BBBB-BBBB-BBBB-BBBB-BBBB')
    expect(card.routes).toEqual([{ kind: 'lan', url: 'wss://192.168.1.9:8765' }])
    expect(parseLaptopPairingLink(card.link)).toMatchObject({ fingerprint: FP_B, code: card.code })
    expect(sessions.readPairingCode()?.shortCode).toBe(card.shortCode)
  })
})

describe('pairing counts on the joining laptop', () => {
  const link = buildLaptopPairingLink({ urls: ['wss://192.168.1.5:8765'], fingerprint: FP_A, code: 'c0de' })
  beforeEach(() => {
    tracked.length = 0
  })

  it('counts a pairing and a linked laptop', async () => {
    await pairing.joinLaptop(fake().deps, { link, mutual: false })
    expect(tracked).toEqual([
      ['pairing', { kind: 'laptop', outcome: 'paired' }],
      ['machine_linked', { kind: 'laptop' }],
    ])
  })

  it.each([
    [{ code: 'unauthorized' }, 'rejected'],
    [{ code: 'timeout' }, 'unreachable'],
    [{ code: 'pin_mismatch' }, 'failed'],
  ])('counts a refused join (%o) as %s', async (openError, outcome) => {
    await expect(pairing.joinLaptop(fake({ openError }).deps, { link })).rejects.toThrow()
    expect(tracked).toEqual([['pairing', { kind: 'laptop', outcome }]])
  })

  it('does not count a form the user has not finished', async () => {
    await expect(pairing.joinLaptop(fake().deps, { address: '192.168.1.5', code: 'ABC234' })).rejects.toThrow()
    expect(tracked).toEqual([])
  })
})

describe('joining', () => {
  const link = buildLaptopPairingLink({ urls: ['wss://192.168.1.5:8765'], fingerprint: FP_A, code: 'c0de' })

  it('keeps the laptop as one peer machine with its routes and token, and pairs back', async () => {
    const f = fake()
    const result = await pairing.joinLaptop(f.deps, { link, scopes: ['move'] })
    expect(result.pairedBack).toBe(true)
    const [machine] = listMachines()
    expect(machine).toMatchObject({ name: 'Laptop A', transportKind: 'peer', installId: 'hub-aaaaaaaa-0001' })
    expect(listRoutes(machine.id).map((r) => [r.kind, r.endpoint, r.tlsFingerprint])).toEqual([
      ['lan', 'wss://192.168.1.5:8765', FP_A],
      ['tailscale', 'wss://100.90.1.2:8765', FP_A],
    ])
    expect(f.tokens.get(machine.id)).toBe('session-on-a')
    expect(f.connected).toEqual([machine.id])
    expect(f.openPeer).toHaveBeenCalledWith(
      'wss://192.168.1.5:8765',
      FP_A,
      { pairing: 'c0de', label: 'Laptop B', device: SELF },
      expect.any(Number),
    )
    // The session handed to A exists here, for A's install, with the ticked scopes.
    const back = f.invoked.find((i) => i.channel === 'peer-link:pair-back')!
    const handed = (back.args[0] as { token: string }).token
    expect(sessions.authenticateSession(handed)).toMatchObject({
      scopes: ['chat', 'move'],
      identity: { installId: 'hub-aaaaaaaa-0001' },
    })
  })

  it('joins again into the same row', async () => {
    const f = fake()
    await pairing.joinLaptop(f.deps, { link, mutual: false })
    await pairing.joinLaptop(f.deps, { link, mutual: false })
    expect(listMachines()).toHaveLength(1)
  })

  it('needs the confirmed certificate on the typed path', async () => {
    const f = fake()
    await expect(pairing.joinLaptop(f.deps, { address: '192.168.1.5', code: 'ABC234' })).rejects.toThrow(
      /certificate first/,
    )
    await pairing.joinLaptop(f.deps, {
      address: '192.168.1.5',
      code: 'abc-234',
      confirmedFingerprint: FP_A,
      mutual: false,
    })
    expect(f.openPeer.mock.calls[0][2]).toMatchObject({ pairing: 'ABC234' })
  })

  it('stores nothing when the certificate is different', async () => {
    const f = fake({ openError: { code: 'pin_mismatch' } })
    await expect(pairing.joinLaptop(f.deps, { link })).rejects.toThrow(/different certificate/)
    expect(listMachines()).toEqual([])
    expect(f.tokens.size).toBe(0)
  })

  it('does not pair back while this computer is not reachable', async () => {
    const f = fake({ endpointOn: false })
    const result = await pairing.joinLaptop(f.deps, { link })
    expect(result.pairedBack).toBe(false)
    expect(result.note).toMatch(/Turn on connections/)
    expect(sessions.listSessions()).toEqual([])
  })

  it('reads an address the way a person types it', () => {
    expect(pairing.addressToRouteUrl('192.168.1.5')).toBe('wss://192.168.1.5:8765')
    expect(pairing.addressToRouteUrl('laptop.local:9000')).toBe('wss://laptop.local:9000')
    expect(pairing.addressToRouteUrl('ws://192.168.1.5:8765')).toBeNull()
    expect(pairing.addressToRouteUrl('')).toBeNull()
  })
})

describe('pair back on laptop A', () => {
  function redeemMutual(installId: string): string {
    const card = sessions.createPairingCode(Date.now(), { kind: 'laptop', scopes: [], mutual: true })
    sessions.redeemPairingCode(card.code, 'Laptop B', ['chat'], { device: { installId } })
    return sessions.listSessions().at(-1)!.id
  }
  const asSession = <T>(id: string, fn: () => T): T =>
    withBackendRequestContext(
      { clientScope: 'x', transport: 'remote', deviceScopes: ['chat'], deviceSessionId: id },
      fn,
    )
  const B_DESCRIPTION = { ...A_DESCRIPTION, installId: 'hub-bbbbbbbb-0001', label: 'Laptop B', tlsFingerprint: FP_B }

  it('keeps the paired laptop once, for the install that paired', () => {
    const f = fake()
    const id = redeemMutual('hub-bbbbbbbb-0001')
    asSession(id, () => pairing.handlePairBack(f.deps, { token: 'tok-on-b', description: B_DESCRIPTION }))
    const [machine] = listMachines()
    expect(machine).toMatchObject({ installId: 'hub-bbbbbbbb-0001', transportKind: 'peer' })
    expect(f.tokens.get(machine.id)).toBe('tok-on-b')
    expect(() =>
      asSession(id, () => pairing.handlePairBack(f.deps, { token: 'again', description: B_DESCRIPTION })),
    ).toThrow(/not permitted/)
  })

  it('refuses another install and a caller with no session', () => {
    const f = fake()
    const id = redeemMutual('hub-cccccccc-0001')
    expect(() =>
      asSession(id, () => pairing.handlePairBack(f.deps, { token: 't', description: B_DESCRIPTION })),
    ).toThrow(/not permitted/)
    expect(() => pairing.handlePairBack(f.deps, { token: 't', description: B_DESCRIPTION })).toThrow(/not permitted/)
    expect(listMachines()).toEqual([])
  })
})

describe('removing a paired laptop', () => {
  it('revokes its session here, tells it, and forgets it', async () => {
    const f = fake()
    const link = buildLaptopPairingLink({ urls: ['wss://192.168.1.5:8765'], fingerprint: FP_A, code: 'c' })
    await pairing.joinLaptop(f.deps, { link })
    const [machine] = listMachines()
    await pairing.removePeerMachine(f.deps, machine.id)
    expect(listMachines()).toEqual([])
    expect(f.tokens.size).toBe(0)
    expect(f.forgotten).toEqual([machine.id])
    expect(f.invoked.some((i) => i.channel === 'peer-link:unpair')).toBe(true)
    expect(sessions.listSessionViews()).toEqual([])
  })
})

describe('unpair from the other laptop', () => {
  const asSession = <T>(id: string, fn: () => T): T =>
    withBackendRequestContext(
      { clientScope: 'x', transport: 'remote', deviceScopes: ['chat'], deviceSessionId: id },
      fn,
    )

  it('forgets the caller machine, answers, then revokes the caller', async () => {
    const f = fake()
    const card = sessions.createPairingCode(Date.now(), { kind: 'laptop', scopes: [], mutual: true })
    const paired = sessions.redeemPairingCode(card.code, 'Laptop B', ['chat'], {
      device: { installId: 'hub-bbbbbbbb-0001' },
    })
    const id = sessions.listSessions()[0].id
    asSession(id, () =>
      pairing.handlePairBack(f.deps, {
        token: 't',
        description: { ...A_DESCRIPTION, installId: 'hub-bbbbbbbb-0001', label: 'Laptop B', tlsFingerprint: FP_B },
      }),
    )
    await asSession(id, () => pairing.handleUnpair(f.deps))
    expect(listMachines()).toEqual([])
    expect(sessions.authenticateSession(paired.session!)).not.toBeNull()
    await new Promise((resolve) => setImmediate(resolve))
    expect(sessions.authenticateSession(paired.session!)).toBeNull()
  })

  it('trusts the install id fixed at pairing, not one a later auth reports', async () => {
    const f = fake()
    const victim = (await import('../../src/main/db/machines')).createMachine(
      { name: 'Laptop C', sshHost: 'x', transportKind: 'peer', installId: 'hub-cccccccc-0001' },
      1,
    )
    const card = sessions.createPairingCode(Date.now(), { kind: 'laptop', scopes: [] })
    const paired = sessions.redeemPairingCode(card.code, 'B', ['chat'], { device: { installId: 'hub-bbbbbbbb-0001' } })
    // The same session now claims to be laptop C.
    sessions.authenticateSession(paired.session!, { device: { installId: 'hub-cccccccc-0001' } })
    const id = sessions.listSessions()[0].id
    await asSession(id, () => pairing.handleUnpair(f.deps))
    expect(listMachines().map((m) => m.id)).toEqual([victim.id])
  })
})

describe('who may manage paired laptops', () => {
  const as = (scopes: string[]) => (fn: () => void) =>
    withBackendRequestContext(
      { clientScope: 'x', transport: 'remote', deviceScopes: scopes as never, deviceSessionId: 's' },
      fn,
    )
  it('this desktop and admin sessions only', () => {
    expect(() => pairing.requireLocalOrAdmin()).not.toThrow()
    expect(() => as(['chat', 'move', 'terminal'])(() => pairing.requireLocalOrAdmin())).toThrow(/not permitted/)
    expect(() => as(['chat', 'admin'])(() => pairing.requireLocalOrAdmin())).not.toThrow()
  })
  it('never makes a peer row from a create or update call', () => {
    expect(() => pairing.withoutPeerFields({ transportKind: 'peer' })).toThrow(/pairing/)
    expect(pairing.withoutPeerFields({ transportKind: 'ssh', installId: 'hub-x' })).toEqual({ transportKind: 'ssh' })
  })
})
