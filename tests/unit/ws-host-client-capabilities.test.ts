/**
 * A desktop update reaches phones installed months earlier, so an event a new
 * backend sends must not reach a client that cannot read it. `hub.children-changed`
 * proved it: an Android build before 0.5.26 drew one notice row per event and grew
 * its feed without bound. The host sends it only to a client that advertises
 * `hub_children_events_v1` in its `hello`, live and on a resume.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { WebSocketServer, WebSocket } from 'ws'
import { AddressInfo } from 'node:net'
import { WsHost } from '../../src/main/backend/ws-host'
import { ProviderChannels } from '../../src/shared/ipc-channels'
import { encodeFrame, decodeFrame } from '../../src/shared/ws-protocol'
import { CLIENT_CAPABILITIES } from '../../src/shared/client-capabilities'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
})

function boot(): Promise<{ port: number; host: WsHost }> {
  return new Promise((resolve) => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    cleanups.push(() => wss.close())
    const host = new WsHost(wss)
    wss.on('listening', () => resolve({ port: (wss.address() as AddressInfo).port, host }))
  })
}

interface Client {
  socket: WebSocket
  /** Runtime event types this client was sent, in order. */
  types: string[]
  ready: { seq: number; gap: boolean }
}

/** Dials, says hello and resolves once the host has answered `ready`. */
function connect(port: number, capabilities?: string[], since?: number, epoch?: string): Promise<Client> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/`)
    cleanups.push(() => socket.close())
    const types: string[] = []
    let settled = false
    socket.on('open', () => socket.send(encodeFrame({ k: 'hello', since, epoch, capabilities })))
    socket.on('message', (data) => {
      const frame = decodeFrame(String(data))
      if (!frame) return
      if (frame.k === 'evt' && frame.ch === ProviderChannels.EVENT) {
        types.push(String((frame.args[0] as { type?: unknown })?.type))
        return
      }
      if (frame.k === 'ready' && !settled) {
        settled = true
        resolve({ socket, types, ready: { seq: frame.seq, gap: frame.gap } })
      }
    })
    socket.on('error', reject)
  })
}

/** Events cross a loopback socket in order, so one round trip drains them. */
function drain(client: Client): Promise<void> {
  return new Promise((resolve) => {
    const id = Math.floor(Math.random() * 1e6)
    const onMessage = (data: Buffer): void => {
      const frame = decodeFrame(String(data))
      if (frame?.k === 'res' && frame.id === id) {
        client.socket.off('message', onMessage)
        resolve()
      }
    }
    client.socket.on('message', onMessage)
    client.socket.send(encodeFrame({ k: 'req', id, ch: 'probe:unregistered', args: [] }))
  })
}

const hubChange = { type: 'hub.children-changed', threadId: 'parent-1' }
const content = { type: 'content', threadId: 'parent-1', messageId: 'm1', text: 'hi' }

describe('WsHost client capability gate', () => {
  it('sends hub.children-changed to a client that advertises it', async () => {
    const { port, host } = await boot()
    const client = await connect(port, ['hub_children_events_v1'])
    host.emit(ProviderChannels.EVENT, hubChange)
    host.emit(ProviderChannels.EVENT, content)
    await drain(client)
    expect(client.types).toEqual(['hub.children-changed', 'content'])
  })

  it('holds it from a client that advertises nothing, and sends everything else', async () => {
    const { port, host } = await boot()
    const client = await connect(port)
    host.emit(ProviderChannels.EVENT, hubChange)
    host.emit(ProviderChannels.EVENT, content)
    await drain(client)
    expect(client.types).toEqual(['content'])
  })

  it('this build advertises it, so the shipped clients keep the event', async () => {
    const { port, host } = await boot()
    const client = await connect(port, [...CLIENT_CAPABILITIES])
    host.emit(ProviderChannels.EVENT, hubChange)
    await drain(client)
    expect(client.types).toEqual(['hub.children-changed'])
  })

  it('applies the same gate to a replay, so a resume is not a way in', async () => {
    const { port, host } = await boot()
    // One event first, so a resume can name a cursor the buffer still holds:
    // a cursor of 0 is ambiguous and answers `gap` instead of replaying.
    host.emit(ProviderChannels.EVENT, content)
    const probe = await connect(port)
    const { epoch } = await new Promise<{ epoch: string }>((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/`)
      cleanups.push(() => socket.close())
      socket.on('open', () => socket.send(encodeFrame({ k: 'hello' })))
      socket.on('message', (data) => {
        const frame = decodeFrame(String(data))
        if (frame?.k === 'ready') {
          socket.close()
          resolve({ epoch: frame.epoch })
        }
      })
    })
    const cursor = probe.ready.seq
    probe.socket.close()
    host.emit(ProviderChannels.EVENT, hubChange)
    host.emit(ProviderChannels.EVENT, content)

    const silent = await connect(port, undefined, cursor, epoch)
    await drain(silent)
    expect(silent.ready.gap).toBe(false)
    expect(silent.types).toEqual(['content'])

    const reader = await connect(port, ['hub_children_events_v1'], cursor, epoch)
    await drain(reader)
    expect(reader.ready.gap).toBe(false)
    expect(reader.types).toEqual(['hub.children-changed', 'content'])
  })
})
