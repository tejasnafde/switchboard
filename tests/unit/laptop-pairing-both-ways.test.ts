/**
 * Laptop pairing is both ways or nothing: the joining laptop must be reachable
 * before it sends the code, the first laptop must reach it back before it keeps
 * anything, a failure on either half rolls back both, and a pairing left one
 * way by an older build is finished from the trusted session without a code.
 */
import { createMigratedDb } from './helpers/test-db'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}))

const pairing = await import('../../src/main/machines/laptop-pairing')
const sessions = await import('../../src/main/backend/device-sessions')
const { createMachine, listMachines } = await import('../../src/main/db/machines')
const { replaceAnnouncedRoutes } = await import('../../src/main/db/machine-routes')
const { withBackendRequestContext } = await import('../../src/main/backend/request-context')
const { buildLaptopPairingLink } = await import('../../src/shared/machine-routes')

const FP_A = 'aa'.repeat(32)
const FP_B = 'bb'.repeat(32)
const SELF = { installId: 'hub-bbbbbbbb-0001', name: 'Laptop B', platform: 'macos' as const }
const A_DESCRIPTION = {
  installId: 'hub-aaaaaaaa-0001',
  label: 'Laptop A',
  alwaysOn: false,
  tlsFingerprint: FP_A,
  routes: [{ kind: 'lan', url: 'wss://192.168.1.5:8765' }],
}
const B_DESCRIPTION = {
  ...A_DESCRIPTION,
  installId: 'hub-bbbbbbbb-0001',
  label: 'Laptop B',
  tlsFingerprint: FP_B,
  routes: [{ kind: 'lan', url: 'wss://192.168.1.9:8765' }],
}
const link = buildLaptopPairingLink({ urls: ['wss://192.168.1.5:8765'], fingerprint: FP_A, code: 'c0de' })

interface Options {
  endpoint?: 'on' | 'off' | 'port-in-use'
  pairBackError?: string
  reachBack?: boolean
}

function fake(over: Options = {}) {
  let endpoint = over.endpoint ?? 'on'
  const tokens = new Map<string, string>()
  const connected: string[] = []
  const invoked: Array<{ channel: string; args: unknown[] }> = []
  const opened: Array<{ url: string; auth: unknown }> = []
  const openPeer = vi.fn(async (url: string, _fp: string, auth: unknown) => {
    opened.push({ url, auth })
    if (over.reachBack === false && (auth as { session?: string }).session === 'tok-on-b') {
      throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'unreachable' })
    }
    return {
      session: 'session-on-a',
      scopes: ['chat'],
      client: {
        invoke: async (channel: string, args: unknown[] = []) => {
          invoked.push({ channel, args })
          if (channel === 'machines:describe-routes') return A_DESCRIPTION
          if (channel === 'peer-link:pair-back' && over.pairBackError) throw new Error(over.pairBackError)
          return { ok: true }
        },
        close: () => {},
      },
    }
  })
  const deps: Parameters<typeof pairing.joinLaptop>[0] = {
    endpoint: () =>
      endpoint === 'on'
        ? { listening: true, port: 8765, reason: null, fingerprint: FP_B }
        : endpoint === 'off'
          ? { listening: false, port: null, reason: 'not enabled' }
          : { listening: false, port: 8765, reason: 'port 8765 is already in use' },
    enableConnections: () => {
      endpoint = 'on'
      return deps.endpoint()
    },
    self: () => ({ identity: SELF, label: 'Laptop B', alwaysOn: false }),
    interfaces: () => ({ en0: [{ address: '192.168.1.9', family: 'IPv4', internal: false }] }),
    openPeer,
    observeFingerprint: async () => FP_A,
    keychainReady: () => true,
    saveToken: (id, token) => tokens.set(id, token),
    loadToken: (id) => tokens.get(id) ?? null,
    deleteToken: (id) => tokens.delete(id),
    connect: (id) => connected.push(id),
    forget: async () => {},
  }
  return { deps, tokens, connected, invoked, opened, openPeer }
}

const liveSessions = () => sessions.listSessionViews()

const asSession = <T>(id: string, fn: () => T): T =>
  withBackendRequestContext({ clientScope: 'x', transport: 'remote', deviceScopes: ['chat'], deviceSessionId: id }, fn)

beforeEach(() => {
  createMigratedDb()
})

describe('readiness before pairing', () => {
  it('says why in one line and offers to turn connections on', () => {
    const f = fake({ endpoint: 'off' })
    expect(pairing.pairingReadiness(f.deps)).toEqual({
      reachable: false,
      reason: 'off',
      canEnable: true,
      message: expect.stringMatching(/connections from other devices are off/i),
    })
  })

  it('cannot offer the button when the endpoint failed for another reason', () => {
    const f = fake({ endpoint: 'port-in-use' })
    expect(pairing.pairingReadiness(f.deps)).toMatchObject({ reachable: false, canEnable: false })
  })

  it('is reachable after turning connections on', () => {
    const f = fake({ endpoint: 'off' })
    expect(pairing.enableConnectionsForPairing(f.deps)).toEqual({ reachable: true })
  })
})

describe('an unreachable joiner', () => {
  it('is refused before the code is sent, and nothing is kept on either side', async () => {
    const f = fake({ endpoint: 'off' })
    await expect(pairing.joinLaptop(f.deps, { link })).rejects.toThrow(/connections from other devices are off/i)
    expect(f.openPeer).not.toHaveBeenCalled()
    expect(listMachines()).toEqual([])
    expect(liveSessions()).toEqual([])
  })

  it('pairs both ways after turning connections on', async () => {
    const f = fake({ endpoint: 'off' })
    pairing.enableConnectionsForPairing(f.deps)
    const result = await pairing.joinLaptop(f.deps, { link })
    expect(result.pairedBack).toBe(true)
    expect(listMachines()).toHaveLength(1)
    expect(liveSessions()).toHaveLength(1)
  })
})

describe('rollback when the second half fails', () => {
  it('keeps no machine, no token and no session here, and tells the other laptop to drop its half', async () => {
    const f = fake({ pairBackError: 'Laptop A could not reach Laptop B at 192.168.1.9:8765.' })
    await expect(pairing.joinLaptop(f.deps, { link })).rejects.toThrow(/could not reach Laptop B/)
    expect(listMachines()).toEqual([])
    expect(f.tokens.size).toBe(0)
    expect(liveSessions()).toEqual([])
    expect(f.invoked.map((i) => i.channel)).toContain('peer-link:unpair')
    expect(f.connected).toEqual([])
  })

  it('also drops an earlier row for that laptop, whose old session the code just replaced there', async () => {
    const old = createMachine(
      { name: 'Laptop A', sshHost: 'x', transportKind: 'peer', installId: A_DESCRIPTION.installId },
      1,
    )
    const f = fake({ pairBackError: 'not permitted' })
    f.tokens.set(old.id, 'old-token')
    await expect(pairing.joinLaptop(f.deps, { link })).rejects.toThrow(/did not accept/)
    expect(listMachines()).toEqual([])
    expect(f.tokens.size).toBe(0)
  })

  it('revokes every session for that laptop here when keeping it fails after the hand-over', async () => {
    const earlier = sessions.mintPeerSession('Laptop A', ['chat'], { installId: A_DESCRIPTION.installId })
    const f = fake()
    f.deps.saveToken = () => {
      throw new Error('keychain write failed')
    }
    await expect(pairing.joinLaptop(f.deps, { link })).rejects.toThrow(/keychain/)
    expect(liveSessions()).toEqual([])
    expect(sessions.authenticateSession(earlier.token)).toBeNull()
    expect(listMachines()).toEqual([])
  })
})

describe('the first laptop checks it can reach the joiner before keeping it', () => {
  function redeemMutual(installId: string): string {
    const card = sessions.createPairingCode(Date.now(), { kind: 'laptop', scopes: [], mutual: true })
    sessions.redeemPairingCode(card.code, 'Laptop B', ['chat'], { device: { installId } })
    return sessions.listSessions().at(-1)!.id
  }

  it('dials the joiner with the handed session and keeps it when that works', async () => {
    const f = fake()
    const id = redeemMutual(B_DESCRIPTION.installId)
    await asSession(id, () => pairing.handlePairBack(f.deps, { token: 'tok-on-b', description: B_DESCRIPTION }))
    expect(f.opened).toEqual([{ url: 'wss://192.168.1.9:8765', auth: { session: 'tok-on-b' } }])
    expect(listMachines()).toHaveLength(1)
  })

  it('refuses with the reason and keeps nothing when the joiner cannot be reached', async () => {
    const f = fake({ reachBack: false })
    const id = redeemMutual(B_DESCRIPTION.installId)
    await expect(
      asSession(id, () => pairing.handlePairBack(f.deps, { token: 'tok-on-b', description: B_DESCRIPTION })),
    ).rejects.toThrow(/could not reach Laptop B at 192\.168\.1\.9:8765/)
    expect(listMachines()).toEqual([])
    expect(f.tokens.size).toBe(0)
  })
})

describe('a pairing left one way', () => {
  function oneWaySession(installId = B_DESCRIPTION.installId): string {
    const card = sessions.createPairingCode(Date.now(), { kind: 'laptop', scopes: [], mutual: false })
    sessions.redeemPairingCode(card.code, 'dock', ['chat'], { device: { installId, name: 'dock' } })
    return sessions.listSessions().at(-1)!.id
  }

  const later = () => Date.now() + 3 * 60_000

  it('is found on the side that holds a session for the other laptop but no machine', () => {
    const f = fake()
    oneWaySession()
    expect(pairing.listOneWayPairs(f.deps, later())).toEqual([{ installId: B_DESCRIPTION.installId, name: 'dock' }])
  })

  it('is not reported while a pairing is still in flight', () => {
    const f = fake()
    oneWaySession()
    expect(pairing.listOneWayPairs(f.deps)).toEqual([])
  })

  it('is not one way once this side holds the other as a machine with a token', () => {
    const f = fake()
    oneWaySession()
    const machine = createMachine(
      { name: 'dock', sshHost: 'x', transportKind: 'peer', installId: B_DESCRIPTION.installId },
      1,
    )
    f.tokens.set(machine.id, 't')
    expect(pairing.listOneWayPairs(f.deps, later())).toEqual([])
  })

  it('is finished without a code: this side asks, the other side confirms and hands over a session', async () => {
    // This side (the Mac) asks over nothing new: it grants a pair-back to the
    // session the other laptop already holds.
    const mac = fake()
    const sessionId = oneWaySession()
    expect(asSession(sessionId, () => pairing.pendingPairRequest(mac.deps))).toEqual({ requested: false })
    pairing.requestFinishPairing(mac.deps, B_DESCRIPTION.installId)
    expect(asSession(sessionId, () => pairing.pendingPairRequest(mac.deps))).toEqual({
      requested: true,
      name: 'Laptop B',
    })
    await asSession(sessionId, () =>
      pairing.handlePairBack(mac.deps, { token: 'tok-on-b', description: B_DESCRIPTION }),
    )
    expect(pairing.listOneWayPairs(mac.deps, later())).toEqual([])
  })

  it('refuses a finish request for a laptop that holds no session here', () => {
    expect(() => pairing.requestFinishPairing(fake().deps, 'hub-unknown-0001')).toThrow(/not paired/)
  })

  it('the other side hands over a session over its stored one', async () => {
    const dock = fake()
    const machine = createMachine(
      { name: 'Laptop A', sshHost: 'x', transportKind: 'peer', installId: A_DESCRIPTION.installId },
      1,
    )
    replaceAnnouncedRoutes(machine.id, A_DESCRIPTION.routes as never, FP_A, [])
    dock.tokens.set(machine.id, 'stored-on-a')
    await pairing.finishPairing(dock.deps, machine.id, ['chat'])
    expect(dock.opened[0]).toEqual({ url: 'wss://192.168.1.5:8765', auth: { session: 'stored-on-a' } })
    const back = dock.invoked.find((i) => i.channel === 'peer-link:pair-back')!
    const handed = (back.args[0] as { token: string }).token
    expect(sessions.authenticateSession(handed)).toMatchObject({ identity: { installId: A_DESCRIPTION.installId } })
  })

  it('the other side revokes the handed session when the first laptop refuses', async () => {
    const dock = fake({ pairBackError: 'not permitted' })
    const machine = createMachine(
      { name: 'Laptop A', sshHost: 'x', transportKind: 'peer', installId: A_DESCRIPTION.installId },
      1,
    )
    replaceAnnouncedRoutes(machine.id, A_DESCRIPTION.routes as never, FP_A, [])
    dock.tokens.set(machine.id, 'stored-on-a')
    await expect(pairing.finishPairing(dock.deps, machine.id, ['chat'])).rejects.toThrow(/did not accept/)
    expect(liveSessions()).toEqual([])
    // Its own half stays: it was working before and still is.
    expect(listMachines()).toHaveLength(1)
  })
})
