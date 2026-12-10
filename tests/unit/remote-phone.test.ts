/** Rules for phones reaching a remote machine directly (src/shared/remote-phone.ts). */
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_REMOTE_PHONE_CONFIG,
  checkRemotePhoneConfig,
  isTailscaleAddress,
  listPhoneInterfaces,
  pairNameLabel,
  parseRemotePhoneConfig,
  phoneBindAddresses,
  remotePhonePairingUrl,
} from '../../src/shared/remote-phone'
import { parsePairingUrl } from '../../apps/mobile/src/lib/pairing'

const FP = 'ab'.repeat(32)

const IFACES = {
  lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
  eth0: [
    { address: '10.0.0.5', family: 'IPv4', internal: false },
    { address: 'fe80::1', family: 'IPv6', internal: false },
  ],
  tailscale0: [
    { address: '100.101.102.103', family: 'IPv4', internal: false },
    { address: 'fd7a:115c:a1e0::1', family: 'IPv6', internal: false },
  ],
  docker0: [{ address: '169.254.3.4', family: 'IPv4', internal: false }],
}

describe('remote phone config', () => {
  it('is off by default and when the row is unreadable', () => {
    expect(parseRemotePhoneConfig(null)).toEqual(DEFAULT_REMOTE_PHONE_CONFIG)
    expect(parseRemotePhoneConfig('{not json')).toEqual(DEFAULT_REMOTE_PHONE_CONFIG)
    expect(parseRemotePhoneConfig(JSON.stringify({ enabled: 'yes' }))).toEqual(DEFAULT_REMOTE_PHONE_CONFIG)
    expect(DEFAULT_REMOTE_PHONE_CONFIG.enabled).toBe(false)
  })

  it('accepts a valid config and refuses a bad port or interface name', () => {
    expect(checkRemotePhoneConfig({ enabled: true })).toEqual({ enabled: true, iface: null, port: 8768 })
    expect(checkRemotePhoneConfig({ enabled: true, iface: 'eth0', port: 9000 })).toEqual({
      enabled: true,
      iface: 'eth0',
      port: 9000,
    })
    expect(typeof checkRemotePhoneConfig({ enabled: true, port: 80 })).toBe('string')
    expect(typeof checkRemotePhoneConfig({ enabled: true, iface: 'eth0; rm -rf /' })).toBe('string')
    expect(typeof checkRemotePhoneConfig(null)).toBe('string')
  })
})

describe('phone interfaces', () => {
  it('recognises the Tailscale range only', () => {
    expect(isTailscaleAddress('100.64.0.1')).toBe(true)
    expect(isTailscaleAddress('100.127.255.254')).toBe(true)
    expect(isTailscaleAddress('100.128.0.1')).toBe(false)
    expect(isTailscaleAddress('100.63.0.1')).toBe(false)
    expect(isTailscaleAddress('10.0.0.5')).toBe(false)
    expect(isTailscaleAddress('fd7a::1')).toBe(false)
  })

  it('lists dialable IPv4 addresses, never loopback or link-local', () => {
    expect(listPhoneInterfaces(IFACES)).toEqual([
      { iface: 'eth0', address: '10.0.0.5', kind: 'lan' },
      { iface: 'tailscale0', address: '100.101.102.103', kind: 'tailscale' },
    ])
  })

  it('binds nothing while off, Tailscale when on, and the chosen interface besides', () => {
    const available = listPhoneInterfaces(IFACES)
    expect(phoneBindAddresses(available, { enabled: false, iface: 'eth0', port: 8768 })).toEqual([])
    expect(phoneBindAddresses(available, { enabled: true, iface: null, port: 8768 }).map((a) => a.address)).toEqual([
      '100.101.102.103',
    ])
    expect(phoneBindAddresses(available, { enabled: true, iface: 'eth0', port: 8768 }).map((a) => a.address)).toEqual([
      '100.101.102.103',
      '10.0.0.5',
    ])
    expect(phoneBindAddresses(available, { enabled: true, iface: 'tailscale0', port: 8768 })).toHaveLength(1)
    expect(phoneBindAddresses(available, { enabled: true, iface: 'missing', port: 8768 })).toHaveLength(1)
  })
})

describe('remote pairing QR', () => {
  it('is the payload phones already parse, plus the machine name', () => {
    const url = remotePhonePairingUrl({
      address: '100.101.102.103',
      port: 8768,
      code: 'c0de-c0de',
      fingerprint: FP,
      label: 'build box & co',
    })
    expect(url).toBe(`ws://100.101.102.103:8768?pair=c0de-c0de&name=build%20box%20%26%20co&fp=${FP}`)
    expect(parsePairingUrl(url)).toEqual({
      url: `ws://100.101.102.103:8768?fp=${FP}`,
      pairing: 'c0de-c0de',
      token: undefined,
      name: 'build box & co',
    })
  })

  it('cleans the label to one bounded line, falling back to the host name', () => {
    expect(pairNameLabel('  dev\nbox‮ ', 'host')).toBe('dev box')
    expect(pairNameLabel('', 'vm-1')).toBe('vm-1')
    expect(pairNameLabel('x'.repeat(200), 'h')).toHaveLength(64)
    expect(pairNameLabel(' ', ' ')).toBe('Remote machine')
  })
})
