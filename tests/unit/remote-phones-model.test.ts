/** Settings > Devices > Phones on remote machines: the pure rules. */
import { describe, expect, it } from 'vitest'
import type { RemotePhoneStatus } from '../../src/shared/remote-phone'
import {
  TAILSCALE_ONLY,
  extraInterfaceOptions,
  listenerSummary,
  statusErrorCopy,
} from '../../src/renderer/components/settings/remote-phones-model'

const TS = { iface: 'tailscale0', address: '100.101.102.103', kind: 'tailscale' as const }
const LAN = { iface: 'eth0', address: '10.0.0.5', kind: 'lan' as const }

function status(patch: Partial<RemotePhoneStatus>): RemotePhoneStatus {
  return {
    config: { enabled: true, iface: null, port: 8768 },
    available: [TS, LAN],
    listening: [],
    fingerprint: 'ab'.repeat(32),
    reason: null,
    ...patch,
  }
}

describe('remote phones model', () => {
  it('offers Tailscale only, then each other interface once', () => {
    expect(extraInterfaceOptions([TS, LAN, { ...LAN, address: '10.0.0.6' }])).toEqual([
      { value: TAILSCALE_ONLY, label: 'Tailscale only' },
      { value: 'eth0', label: 'Also eth0 (10.0.0.5)' },
    ])
  })

  it('says where phones connect, or why they cannot', () => {
    expect(listenerSummary(status({ config: { enabled: false, iface: null, port: 8768 } })).ok).toBe(true)
    expect(listenerSummary(status({ listening: [TS, LAN] }))).toEqual({
      ok: true,
      text: 'Phones can connect at 100.101.102.103:8768, 10.0.0.5:8768 over TLS.',
    })
    expect(listenerSummary(status({ reason: 'no Tailscale address on this machine' }))).toEqual({
      ok: false,
      text: 'Not listening: no Tailscale address on this machine',
    })
  })

  it('names an older server only when the channel is missing', () => {
    expect(statusErrorCopy('vm', new Error('no handler: mobile-pairing:remote-status'))).toMatch(
      /older Switchboard server/,
    )
    expect(statusErrorCopy('vm', new Error('request timed out'))).toBe('Could not reach vm: request timed out')
  })
})
