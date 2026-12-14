import { describe, expect, it } from 'vitest'
import { WebBackend, brokerMachineToMachine, socketBase } from '../../apps/web/src/web-backend'
import type { BrokerMachine } from '../../apps/web/src/lib/broker-client'
import { TransportRouter } from '../../src/preload/transport-router'
import { RoutingTable } from '../../src/preload/routing-table'
import type { Transport } from '../../src/shared/transport'

function memoryStorage() {
  const m = new Map<string, string>()
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  }
}

const mac: BrokerMachine = {
  installId: 'inst-mac',
  label: 'studio-mac',
  kind: 'desktop',
  alwaysOn: false,
  routes: [{ kind: 'tailscale-https', url: 'https://studio-mac.tail1234.ts.net/' }],
  fingerprint: 'AB12',
  enrolledAt: 1,
  lastSeenAt: 2,
}
const noRoute: BrokerMachine = { ...mac, installId: 'inst-box', label: 'build-box', routes: [] }

describe('WebBackend (the browser local backend)', () => {
  it('lists broker machines as desktop machine rows keyed by install id', async () => {
    const b = new WebBackend(memoryStorage())
    b.setMachines([mac, noRoute])
    const rows = (await b.invoke('machines:list')) as ReturnType<typeof brokerMachineToMachine>[]
    expect(rows.map((r) => [r.id, r.name, r.transportKind, r.sshHost])).toEqual([
      ['inst-mac', 'studio-mac', 'peer', 'studio-mac.tail1234.ts.net'],
      ['inst-box', 'build-box', 'peer', ''],
    ])
  })

  it('reports a machine with a route as dialable and one without as offline', async () => {
    const b = new WebBackend(memoryStorage())
    b.setMachines([mac, noRoute])
    expect(await b.invoke('machines:get-statuses')).toEqual({
      'inst-mac': { status: 'connected', url: 'wss://studio-mac.tail1234.ts.net' },
      'inst-box': { status: 'offline', url: null },
    })
    expect(b.links).toEqual({ 'inst-mac': { state: 'connecting' }, 'inst-box': { state: 'no-route' } })
  })

  it('turns socket state into the status events the machine store reads', () => {
    const b = new WebBackend(memoryStorage())
    b.setMachines([mac])
    const seen: unknown[][] = []
    b.on('machines:status', (...args) => seen.push(args))
    b.setLink('inst-mac', { state: 'approval', fingerprint: 'AB12' })
    b.setLink('inst-mac', { state: 'approval', fingerprint: 'AB12' }) // same state, no repeat
    b.setLink('inst-mac', { state: 'connected' })
    expect(seen).toEqual([
      [
        'inst-mac',
        'error',
        'wss://studio-mac.tail1234.ts.net',
        'Waiting for this browser to be approved on the machine',
        true,
      ],
      ['inst-mac', 'connected', 'wss://studio-mac.tail1234.ts.net'],
    ])
  })

  it('keeps settings in browser storage and refuses what needs a computer', async () => {
    const b = new WebBackend(memoryStorage())
    await b.invoke('settings:set', 'theme', 'light')
    expect(await b.invoke('settings:get', 'theme')).toBe('light')
    await expect(b.invoke('terminal:create', {})).rejects.toThrow(/not available in the browser/)
    await expect(b.invoke('app:open-folder')).rejects.toThrow(/not available in the browser/)
  })

  it('builds the socket base from the https route', () => {
    expect(socketBase('https://h.ts.net/')).toBe('wss://h.ts.net')
    expect(socketBase('http://127.0.0.1:8769')).toBe('ws://127.0.0.1:8769')
  })
})

describe('browser window.api routing', () => {
  function fake(name: string, calls: string[]): Transport {
    return {
      invoke: async <T>(channel: string) => {
        calls.push(`${name}:${channel}`)
        return [] as T
      },
      send: () => {},
      on: () => () => {},
    }
  }

  it('sends a chat call to its machine and a machine-list call to the browser backend', async () => {
    const calls: string[] = []
    const table = new RoutingTable()
    const router = new TransportRouter(fake('browser', calls), (ch, args) => table.resolve(ch, args))
    router.register('inst-mac', fake('mac', calls))
    table.bind('thread-1', 'inst-mac')
    table.bindPath('/repo', 'inst-mac')
    await router.invoke('provider:send-turn', { threadId: 'thread-1' })
    await router.invoke('files:list', { repoRoot: '/repo' })
    await router.invoke('machines:list')
    expect(calls).toEqual(['mac:provider:send-turn', 'mac:files:list', 'browser:machines:list'])
  })
})

describe('usage counts in the browser', () => {
  it('answers the renderer track call locally instead of throwing', async () => {
    const b = new WebBackend(memoryStorage())
    await expect(b.invoke('analytics:track', 'run_on_chosen', { target: 'ssh' })).resolves.toBe(false)
  })
})
