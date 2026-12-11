/**
 * A loopback port per paired laptop that forwards bytes to the laptop's
 * active route over TLS pinned to its certificate.
 *
 * The renderer dials `ws://127.0.0.1:<port>/?auth=frame` exactly as it dials
 * an ssh tunnel, and authenticates with the laptop session in its auth frame,
 * so the existing transport, resume and routing work unchanged. The relay
 * itself holds no credential: a local process that reaches the port still
 * needs the session token. The port stays the same for the relay's life, so
 * a route change only drops the open sockets and the transport resumes from
 * its cursor on the same URL.
 */
import { createServer, type Server, type Socket } from 'node:net'
import type { TLSSocket } from 'node:tls'
import type { MachineRoute } from '@shared/machine-routes'
import { connectPinned, PinMismatchError } from './peer-client'

export interface PeerRelayEvents {
  /** An upstream closed while its local side was still open. */
  onUpstreamDropped(): void
  onPinMismatch(): void
  onLog?(message: string): void
}

export class PeerRelay {
  private server: Server | null = null
  private port: number | null = null
  private target: MachineRoute | null = null
  private readonly pairs = new Set<{ local: Socket; upstream: TLSSocket; closing: boolean }>()

  constructor(private readonly events: PeerRelayEvents) {}

  async start(): Promise<string> {
    if (this.server && this.port) return this.url()
    const server = createServer((local) => this.accept(local))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    const address = server.address()
    this.port = typeof address === 'object' && address ? address.port : null
    this.server = server
    if (!this.port) throw new Error('the relay got no port')
    return this.url()
  }

  url(): string {
    return `ws://127.0.0.1:${this.port}`
  }

  /** New connections go to `route`; the open ones are dropped so they redial there. */
  setTarget(route: MachineRoute | null): void {
    const changed = this.target?.id !== route?.id || this.target?.endpoint !== route?.endpoint
    this.target = route
    if (changed) this.dropAll()
  }

  dropAll(): void {
    for (const pair of this.pairs) {
      pair.closing = true
      pair.upstream.destroy()
      pair.local.destroy()
    }
    this.pairs.clear()
  }

  close(): void {
    this.dropAll()
    this.server?.close()
    this.server = null
    this.port = null
  }

  private accept(local: Socket): void {
    const route = this.target
    if (!route || !route.tlsFingerprint) {
      local.destroy()
      return
    }
    local.pause()
    const upstream = connectPinned(route.endpoint, route.tlsFingerprint)
    const pair = { local, upstream, closing: false }
    this.pairs.add(pair)
    let localClosed = false
    upstream.once('secureConnect', () => {
      if (upstream.destroyed) return
      local.pipe(upstream)
      upstream.pipe(local)
      local.resume()
    })
    upstream.on('error', (err) => {
      if (err instanceof PinMismatchError) this.events.onPinMismatch()
      else this.events.onLog?.(`relay upstream error: ${err.message}`)
    })
    upstream.once('close', () => {
      this.pairs.delete(pair)
      if (localClosed || pair.closing) return
      local.destroy()
      // Dropped by the far side or the network, not by us or the renderer.
      if (this.target?.id === route.id) this.events.onUpstreamDropped()
    })
    local.on('error', (err) => this.events.onLog?.(`relay local socket error: ${err.message}`))
    local.once('close', () => {
      localClosed = true
      this.pairs.delete(pair)
      upstream.destroy()
    })
  }
}
