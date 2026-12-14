/**
 * Labs `laptop_discovery`: the list of other Switchboard desktops on the
 * tailnet, and the six-digit number both screens show before a pairing.
 */
import { describe, expect, it } from 'vitest'
import { discoveryList, pairingNumber, tailscaleCandidates } from '../../src/main/machines/laptop-discovery'

const FP_A = 'aa'.repeat(32)
const FP_B = 'bb'.repeat(32)

describe('the matching number', () => {
  it('is six digits in two groups', () => {
    expect(pairingNumber(FP_A, FP_B)).toMatch(/^\d{3} \d{3}$/)
  })

  it('is the same on both laptops, whichever side computes it', () => {
    expect(pairingNumber(FP_A, FP_B)).toBe(pairingNumber(FP_B, FP_A))
  })

  it('changes when either certificate changes', () => {
    const other = 'cc'.repeat(32)
    expect(pairingNumber(FP_A, other)).not.toBe(pairingNumber(FP_A, FP_B))
    expect(pairingNumber(other, FP_B)).not.toBe(pairingNumber(FP_A, FP_B))
  })

  it('refuses something that is not a fingerprint', () => {
    expect(() => pairingNumber('nope', FP_B)).toThrow()
  })
})

const STATUS = {
  Self: { HostName: 'Tejass-MacBook-Air', TailscaleIPs: ['100.64.0.1', 'fd7a::1'], OS: 'macOS', Online: true },
  Peer: {
    n1: {
      HostName: 'dock',
      DNSName: 'dock.tail1234.ts.net.',
      TailscaleIPs: ['100.64.0.2', 'fd7a::2'],
      OS: 'windows',
      Online: true,
    },
    n2: { HostName: 'pixel', TailscaleIPs: ['100.64.0.3'], OS: 'android', Online: true },
    n3: { HostName: 'old-box', TailscaleIPs: ['100.64.0.4'], OS: 'linux', Online: false },
    n4: { HostName: 'aardvark', TailscaleIPs: ['100.64.0.5'], OS: 'linux', Online: true },
  },
}

describe('tailnet candidates', () => {
  it('lists online desktops by name with a wss address on the pairing port, never this one or a phone', () => {
    expect(tailscaleCandidates(STATUS, 8765)).toEqual([
      { name: 'aardvark', url: 'wss://100.64.0.5:8765' },
      { name: 'dock', url: 'wss://100.64.0.2:8765' },
    ])
  })

  it('reads nothing from output it does not understand', () => {
    expect(tailscaleCandidates(null, 8765)).toEqual([])
    expect(tailscaleCandidates({ Peer: 'x' }, 8765)).toEqual([])
  })
})

describe('the discovery list', () => {
  it('keeps the candidates where Switchboard answered, marks paired ones, and shows the number', () => {
    const list = discoveryList(
      [
        { name: 'aardvark', url: 'wss://100.64.0.5:8765' },
        { name: 'dock', url: 'wss://100.64.0.2:8765' },
        { name: 'paired', url: 'wss://100.64.0.6:8765' },
      ],
      new Map([
        ['wss://100.64.0.2:8765', FP_B],
        ['wss://100.64.0.6:8765', 'cc'.repeat(32)],
      ]),
      FP_A,
      new Set(['cc'.repeat(32)]),
    )
    expect(list).toEqual([
      {
        name: 'dock',
        url: 'wss://100.64.0.2:8765',
        fingerprint: FP_B,
        number: pairingNumber(FP_A, FP_B),
        paired: false,
      },
      {
        name: 'paired',
        url: 'wss://100.64.0.6:8765',
        fingerprint: 'cc'.repeat(32),
        number: pairingNumber(FP_A, 'cc'.repeat(32)),
        paired: true,
      },
    ])
  })

  it('drops this computer if the tailnet lists it under another name', () => {
    expect(
      discoveryList(
        [{ name: 'me', url: 'wss://100.64.0.9:8765' }],
        new Map([['wss://100.64.0.9:8765', FP_A]]),
        FP_A,
        new Set(),
      ),
    ).toEqual([])
  })
})
