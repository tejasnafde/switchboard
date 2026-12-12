/**
 * Unit tests for shared client core (`src/shared/client/*`), WsTransport web
 * ticket challenge-response & renewal, web cache LRU eviction, and sandboxed visuals.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { WebSocketServer, WebSocket as NodeWebSocket } from 'ws'
import { WsTransport, type TransportSocket } from '../../src/shared/ws-transport'
import { SwitchboardClient } from '../../src/shared/client/api'
import { profilesFor } from '../../src/shared/client/profiles'
import { approvalActions } from '../../src/shared/client/approval-actions'
import { eventRowCopy } from '../../src/shared/client/event-rows'
import { queuedTurnBody } from '../../src/shared/client/outbox-model'
import { buildTurn } from '../../src/shared/client/turn-submit'
import { hidesSystemRow } from '../../src/shared/client/thread-history'
import { WsHost } from '../../src/main/backend/ws-host'
import {
  JtiReplayCache,
  computeJwkThumbprint,
  signWebTicketForTest,
  verifyWebTicket,
} from '../../src/main/backend/web-ticket'
import { createWebBrowserKeyStore } from '../../src/main/backend/web-browser-keys'
import {
  BROWSER_REVOKED_CLOSE,
  challengeSigningPayload,
  isOriginAllowed,
  type EcPublicKeyJwk,
} from '../../src/shared/web-auth'
import { selectTranscriptKeysToEvict } from '../../apps/web/src/lib/cache'
import { buildSandboxedVisualSrcDoc, extractVisualBlocks } from '../../apps/web/src/lib/sandbox-visual'
import edgeWorker from '../../apps/web/edge/worker.js'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
})

function makeEcPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const jwk = publicKey.export({ format: 'jwk' }) as EcPublicKeyJwk
  return { publicKey, privateKey, jwk, thumbprint: computeJwkThumbprint(jwk) }
}

describe('Shared client core exports', () => {
  it('exposes pure modules shared by Expo mobile and apps/web', () => {
    expect(typeof SwitchboardClient).toBe('function')
    expect(typeof profilesFor).toBe('function')
    expect(typeof approvalActions).toBe('function')
    expect(typeof eventRowCopy).toBe('function')
    expect(typeof queuedTurnBody).toBe('function')
    expect(typeof buildTurn).toBe('function')
    expect(typeof hidesSystemRow).toBe('function')
  })
})

describe('WsTransport webAuthProvider end-to-end with WsHost', () => {
  it('handles challenge-response ticket auth, pending approval (4004), and RPC calls after approval', async () => {
    const broker = makeEcPair()
    const browser = makeEcPair()
    const settings = new Map<string, string>()
    const browserKeys = createWebBrowserKeyStore({
      getSetting: (k) => settings.get(k) ?? null,
      setSetting: (k, v) => settings.set(k, v),
    })
    const replayCache = new JtiReplayCache()
    const machineId = 'machine-e2e-1'
    const allowedOrigins = ['https://web.switchboard.tn07.dev']

    const wss = new WebSocketServer({
      port: 0,
      host: '127.0.0.1',
      verifyClient: ({ origin }) => isOriginAllowed(origin, allowedOrigins),
    })
    const host = new WsHost(wss, undefined, undefined, true, undefined, undefined, {
      machineId,
      allowedOrigins,
      authenticateWebTicket: (input) => {
        const v = verifyWebTicket({
          ticket: input.ticket,
          browserPublicKeyJwk: input.browserPublicKeyJwk,
          challenge: input.challenge,
          challengeSig: input.challengeSig,
          expectedMachineId: machineId,
          expectedEndpointOrigin: 'https://machine-e2e-1.tail1234.ts.net',
          brokerKeys: [{ ...broker.jwk, kid: 'k1' }],
          replayCache,
        })
        if (!v.ok) return { status: 'rejected', error: v.error }
        return browserKeys.authorizeBrowserKey({
          browserKeyId: v.browserKeyId,
          device: input.device,
          address: input.address,
        })
      },
    })
    host.handle('app:get-projects', () => [{ path: '/repo', name: 'switchboard' }])
    await new Promise<void>((resolve) => wss.on('listening', () => resolve()))
    const port = (wss.address() as AddressInfo).port
    cleanups.push(() => {
      host.dispose()
      wss.close()
    })

    let jtiCounter = 0
    const makeTransport = () => {
      const transport = new WsTransport(
        `ws://127.0.0.1:${port}/?auth=frame`,
        5_000,
        { baseMs: 100, capMs: 500 },
        {
          device: { installId: 'web-browser-test1', name: 'Chrome on macOS', platform: 'web' },
          webAuthProvider: async ({ nonce, machineId: targetId }) => {
            jtiCounter += 1
            const jti = `jti-e2e-${jtiCounter}`
            const nowSec = Math.floor(Date.now() / 1000)
            const ticket = signWebTicketForTest(
              {
                sub: 'owner',
                machineId: targetId,
                browserKeyId: browser.thumbprint,
                jti,
                iat: nowSec,
                exp: nowSec + 60,
                scopes: ['chat'],
              },
              broker.privateKey,
              'k1',
            )
            const challengeSig = cryptoSign(
              'sha256',
              Buffer.from(
                challengeSigningPayload(nonce, targetId, jti, 'https://machine-e2e-1.tail1234.ts.net'),
                'utf8',
              ),
              { key: browser.privateKey, dsaEncoding: 'ieee-p1363' },
            ).toString('base64url')
            return { ticket, browserPublicKeyJwk: browser.jwk, challengeSig }
          },
        },
        (url) =>
          new NodeWebSocket(url, {
            headers: { Origin: 'https://web.switchboard.tn07.dev' },
          }) as unknown as TransportSocket,
      )
      cleanups.push(() => transport.close())
      return transport
    }

    // 1. First dial: blocked with 4004 pending approval
    const t1 = makeTransport()
    const pendingSeen = await new Promise<string>((resolve) => {
      t1.onPendingApproval = (n) => resolve(n.browserKeyId)
    })
    expect(pendingSeen).toBe(browser.thumbprint)
    await new Promise<void>((resolve) => {
      if (!t1.isAlive()) return resolve()
      t1.onStateChange = (s) => {
        if (s === 'closed') resolve()
      }
    })
    expect(t1.approvalRequired).toBe(true)
    expect(t1.authRejected).toBe(false)

    // 2. Machine owner approves browser -> second dial connects and invokes SwitchboardClient RPC
    expect(browserKeys.approveBrowserKey(browser.thumbprint)).not.toBeNull()
    const t2 = makeTransport()
    const readyP = new Promise<void>((resolve) => {
      t2.onBackendReady = () => resolve()
    })
    await readyP
    const client = new SwitchboardClient(t2)
    const projects = await client.getProjects()
    expect(projects).toEqual([{ path: '/repo', name: 'switchboard' }])
  })

  it('keeps 4001 retryable on webAuthProvider transports and closes terminally only on 4005 BROWSER_REVOKED_CLOSE (Finding 2)', () => {
    const fakeSockets: Array<{ listeners: Map<string, Array<(ev?: unknown) => void>> }> = []
    const transport = new WsTransport(
      'wss://host.tail1234.ts.net/?auth=frame',
      5_000,
      { baseMs: 10_000, capMs: 10_000 },
      {
        webAuthProvider: async () => {
          throw new Error('not called in close-code test')
        },
      },
      () => {
        const listeners = new Map<string, Array<(ev?: unknown) => void>>()
        const sock = {
          listeners,
          send: () => {},
          close: () => {},
          addEventListener: (type: string, fn: (ev?: unknown) => void) => {
            const arr = listeners.get(type) ?? []
            arr.push(fn)
            listeners.set(type, arr)
          },
        }
        fakeSockets.push(sock)
        return sock as unknown as TransportSocket
      },
    )
    cleanups.push(() => transport.close())

    // 4001 (transient error like JWKS not cached yet or expired 1h session) stays alive/reconnecting
    for (const fn of fakeSockets[0].listeners.get('close') ?? []) fn({ code: 4001 })
    expect(transport.isAlive()).toBe(true)
    expect(transport.browserRevoked).toBe(false)

    // 4005 (explicit revocation) closes terminally and sets browserRevoked = true
    transport.forceReconnect()
    const latest = fakeSockets[fakeSockets.length - 1]
    for (const fn of latest.listeners.get('close') ?? []) fn({ code: BROWSER_REVOKED_CLOSE })
    expect(transport.isAlive()).toBe(false)
    expect(transport.browserRevoked).toBe(true)
  })
})

describe('Edge Worker cookie stripping (Finding 3)', () => {
  it('strips Cookie and Authorization headers on the Cloudflare Pages leg while keeping them for /api/*', async () => {
    const seen: Array<{ url: string; cookie: string | null; auth: string | null }> = []
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (req: Request | URL | string) => {
      const r = req instanceof Request ? req : new Request(String(req))
      seen.push({ url: r.url, cookie: r.headers.get('cookie'), auth: r.headers.get('authorization') })
      return new Response('ok', { status: 200 })
    }) as typeof fetch
    cleanups.push(() => {
      globalThis.fetch = origFetch
    })

    const env = {
      BROKER_ORIGIN: 'https://switchboard-broker.run.app',
      PAGES_ORIGIN: 'https://switchboard-web.pages.dev',
      SWITCHBOARD_EDGE_SECRET: 'edge-sec',
    }
    await edgeWorker.fetch(
      new Request('https://web.switchboard.tn07.dev/assets/app.js', {
        headers: { Cookie: 'sb_web_session=secret', Authorization: 'Bearer tok' },
      }),
      env,
    )
    await edgeWorker.fetch(
      new Request('https://web.switchboard.tn07.dev/api/me', {
        headers: { Cookie: 'sb_web_session=secret' },
      }),
      env,
    )

    expect(seen[0].url).toBe('https://switchboard-web.pages.dev/assets/app.js')
    expect(seen[0].cookie).toBeNull()
    expect(seen[0].auth).toBeNull()
    expect(seen[1].url).toBe('https://switchboard-broker.run.app/api/me')
    expect(seen[1].cookie).toBe('sb_web_session=secret')
  })
})

describe('Web cache LRU eviction and sandboxed visuals', () => {
  it('caps cached transcripts at 20 per machine and 50 MB total', () => {
    const entries = Array.from({ length: 25 }, (_, i) => ({
      key: `m1:c${i}`,
      machineId: 'm1',
      byteSize: 1000,
      accessedAt: i + 1,
    }))
    const evicted = selectTranscriptKeysToEvict(entries, 20, 50_000_000)
    expect(evicted).toHaveLength(5)
    expect(evicted).toContain('m1:c0')
    expect(evicted).not.toContain('m1:c24')

    const bigEvicted = selectTranscriptKeysToEvict(
      [
        { key: 'm1:old', machineId: 'm1', byteSize: 30_000_000, accessedAt: 1 },
        { key: 'm1:new', machineId: 'm1', byteSize: 30_000_000, accessedAt: 2 },
      ],
      20,
      50_000_000,
    )
    expect(bigEvicted).toEqual(['m1:old'])
  })

  it('extracts visual fences and builds strict connect-src none CSP srcdoc', () => {
    const md =
      'Intro\n```chart title="Latency"\n{"type":"bar","labels":["A"],"series":[{"name":"ms","values":[42]}]}\n```\nEnd'
    const { strippedMarkdown, blocks } = extractVisualBlocks(md)
    expect(blocks).toHaveLength(1)
    expect(blocks[0].kind).toBe('chart')
    expect(blocks[0].title).toBe('Latency')
    expect(strippedMarkdown).toContain('Latency')

    const srcDoc = buildSandboxedVisualSrcDoc(blocks[0], 'dark')
    expect(srcDoc).toContain("connect-src 'none'")
    expect(srcDoc).toContain('Latency')
  })
})
