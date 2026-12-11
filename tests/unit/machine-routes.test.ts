import { describe, expect, it } from 'vitest'
import {
  buildLaptopPairingLink,
  classifyAddress,
  defaultRoutePriority,
  fingerprintCheck,
  generateShortCode,
  isPairingShortCode,
  isSecureRouteUrl,
  localRouteCandidates,
  normalizeShortCode,
  orderRoutes,
  parseLaptopPairingLink,
  parsePeerRoutesDescription,
  routeCooldownUntil,
  ROUTE_COOLDOWN_MS,
  type MachineRoute,
} from '../../src/shared/machine-routes'

const FP = 'ab'.repeat(32)

function route(over: Partial<MachineRoute>): MachineRoute {
  return {
    id: over.id ?? 'r',
    machineId: 'm1',
    kind: 'lan',
    priority: 10,
    endpoint: 'wss://192.168.1.5:8765',
    tlsFingerprint: FP,
    lastOkAt: null,
    cooldownUntil: null,
    ...over,
  }
}

describe('classifyAddress', () => {
  it('names the tailnet range tailscale', () => {
    expect(classifyAddress('100.101.102.103')).toBe('tailscale')
    expect(classifyAddress('100.64.0.1')).toBe('tailscale')
    expect(classifyAddress('fd7a:115c:a1e0::1')).toBe('tailscale')
  })
  it('names private ranges lan', () => {
    expect(classifyAddress('192.168.1.5')).toBe('lan')
    expect(classifyAddress('10.0.0.9')).toBe('lan')
    expect(classifyAddress('172.20.1.1')).toBe('lan')
  })
  it('never offers loopback, link-local or a public address', () => {
    expect(classifyAddress('127.0.0.1')).toBeNull()
    expect(classifyAddress('169.254.3.4')).toBeNull()
    expect(classifyAddress('8.8.8.8')).toBeNull()
    expect(classifyAddress('100.128.0.1')).toBeNull()
    expect(classifyAddress('172.32.0.1')).toBeNull()
  })
})

describe('localRouteCandidates', () => {
  it('lists LAN and tailnet addresses as wss routes, faster first', () => {
    const routes = localRouteCandidates(
      {
        en0: [{ address: '192.168.1.5', family: 'IPv4', internal: false }],
        utun4: [{ address: '100.90.1.2', family: 'IPv4', internal: false }],
        lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
      },
      8765,
    )
    expect(routes).toEqual([
      { kind: 'lan', url: 'wss://192.168.1.5:8765' },
      { kind: 'tailscale', url: 'wss://100.90.1.2:8765' },
    ])
  })
})

describe('isSecureRouteUrl', () => {
  it('accepts wss only and refuses plain ws off loopback', () => {
    expect(isSecureRouteUrl('wss://192.168.1.5:8765')).toBe(true)
    expect(isSecureRouteUrl('ws://192.168.1.5:8765')).toBe(false)
    expect(isSecureRouteUrl('https://192.168.1.5:8765')).toBe(false)
    expect(isSecureRouteUrl('wss://192.168.1.5:8765/?token=x')).toBe(false)
    expect(isSecureRouteUrl('not a url')).toBe(false)
  })
})

describe('orderRoutes', () => {
  it('sorts by priority and skips routes cooling down', () => {
    const now = 1_000_000
    const lan = route({ id: 'lan', kind: 'lan', priority: 10, cooldownUntil: now + 1 })
    const ts = route({ id: 'ts', kind: 'tailscale', priority: 20 })
    const direct = route({ id: 'd', kind: 'direct-wss', priority: 30 })
    expect(orderRoutes([direct, lan, ts], now).map((r) => r.id)).toEqual(['ts', 'd'])
    expect(orderRoutes([direct, lan, ts], now + 2).map((r) => r.id)).toEqual(['lan', 'ts', 'd'])
  })
  it('only orders direct routes the supervisor can dial', () => {
    const ssh = route({ id: 's', kind: 'ssh', priority: 40, endpoint: 'devbox' })
    expect(orderRoutes([ssh], 0)).toEqual([])
  })
  it('defaults priority by kind', () => {
    expect(defaultRoutePriority('lan')).toBeLessThan(defaultRoutePriority('tailscale'))
    expect(defaultRoutePriority('tailscale')).toBeLessThan(defaultRoutePriority('direct-wss'))
    expect(defaultRoutePriority('direct-wss')).toBeLessThan(defaultRoutePriority('ssh'))
  })
  it('cools a failed route for five minutes', () => {
    expect(ROUTE_COOLDOWN_MS).toBe(5 * 60_000)
    expect(routeCooldownUntil(100)).toBe(100 + ROUTE_COOLDOWN_MS)
  })
})

describe('short pairing code', () => {
  it('is six characters from an alphabet without look-alikes', () => {
    for (let i = 0; i < 50; i++) {
      const code = generateShortCode()
      expect(code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/)
      expect(isPairingShortCode(code)).toBe(true)
    }
  })
  it('normalizes what a person types', () => {
    expect(normalizeShortCode(' abc-d2e ')).toBe('ABCD2E')
    expect(normalizeShortCode('abc d2e')).toBe('ABCD2E')
    expect(isPairingShortCode('ABCD2')).toBe(false)
    expect(isPairingShortCode('ABCD1E')).toBe(false)
  })
})

describe('fingerprintCheck', () => {
  it('shows the first 80 bits in five groups', () => {
    expect(fingerprintCheck('0123456789abcdef'.repeat(4))).toBe('0123-4567-89AB-CDEF-0123')
  })
})

describe('laptop pairing link', () => {
  it('round-trips routes, pin, code and name', () => {
    const link = buildLaptopPairingLink({
      urls: ['wss://192.168.1.5:8765', 'wss://100.90.1.2:8765'],
      fingerprint: FP,
      code: 'code-123',
      name: 'Work laptop',
    })
    expect(link.startsWith('switchboard-pair:')).toBe(true)
    expect(parseLaptopPairingLink(link)).toEqual({
      urls: ['wss://192.168.1.5:8765', 'wss://100.90.1.2:8765'],
      fingerprint: FP,
      code: 'code-123',
      name: 'Work laptop',
    })
  })
  it('refuses a link with no pin, no code, or a plain ws route', () => {
    expect(parseLaptopPairingLink('switchboard-pair:?v=1&u=wss%3A%2F%2F1.2.3.4%3A1&code=x')).toBeNull()
    expect(parseLaptopPairingLink(`switchboard-pair:?v=1&u=wss%3A%2F%2F1.2.3.4%3A1&fp=${FP}`)).toBeNull()
    expect(parseLaptopPairingLink(`switchboard-pair:?v=1&u=ws%3A%2F%2F192.168.1.5%3A1&fp=${FP}&code=x`)).toBeNull()
    expect(parseLaptopPairingLink('https://example.com')).toBeNull()
  })
})

describe('parsePeerRoutesDescription', () => {
  it('keeps secure routes and drops the rest', () => {
    const parsed = parsePeerRoutesDescription({
      installId: 'hub-1234567890',
      label: 'Laptop A',
      alwaysOn: false,
      tlsFingerprint: FP,
      routes: [
        { kind: 'lan', url: 'wss://192.168.1.5:8765' },
        { kind: 'lan', url: 'ws://192.168.1.5:8765' },
        { kind: 'bogus', url: 'wss://1.2.3.4:1' },
      ],
    })
    expect(parsed).toEqual({
      installId: 'hub-1234567890',
      label: 'Laptop A',
      alwaysOn: false,
      tlsFingerprint: FP,
      routes: [{ kind: 'lan', url: 'wss://192.168.1.5:8765' }],
    })
  })
  it('refuses a description without an install id or pin', () => {
    expect(parsePeerRoutesDescription({ label: 'x', routes: [] })).toBeNull()
    expect(parsePeerRoutesDescription({ installId: 'hub-1234567890', label: 'x', routes: [] })).toBeNull()
  })
})
