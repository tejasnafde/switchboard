/**
 * Security tests for the browser-facing WebSocket auth boundary:
 *  - WEB_SCOPES ceiling (chat only; never admin, terminal, or hub)
 *  - ADMIN_ONLY_SETTING_FAMILIES protection for `webBroker.*`
 *  - Strict HTTP Origin allowlist during WebSocket upgrade
 *  - ES256 broker ticket verification, machineId match, TTL/expiry, single-use jti replay rejection
 *  - WebCrypto P-256 challenge signature bound to (challenge, machineId, jti)
 *  - Per-machine browser key approval (on by default) and immediate revocation
 *  - In-place re-authentication before 1-hour session expiry
 */
import { describe, it, expect, afterEach } from 'vitest'
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { WebSocketServer, WebSocket } from 'ws'
import {
  ADMIN_ONLY_SETTING_FAMILIES,
  LAPTOP_DEFAULT_SCOPES,
  WEB_SCOPES,
  isChannelAllowed,
  isSettingReadAllowed,
  isSettingWriteAllowed,
} from '../../src/shared/device-auth'
import { labsFlagOn } from '../../src/shared/labs'
import {
  BROWSER_APPROVAL_REQUIRED_CLOSE,
  BROWSER_REVOKED_CLOSE,
  DEFAULT_WEB_ALLOWED_ORIGINS,
  challengeSigningPayload,
  isOriginAllowed,
  normalizeEndpointOrigin,
  type EcPublicKeyJwk,
  type WebTicketPayload,
} from '../../src/shared/web-auth'
import {
  JtiReplayCache,
  computeJwkThumbprint,
  signWebTicketForTest,
  verifyWebTicket,
} from '../../src/main/backend/web-ticket'
import { createWebBrowserKeyStore } from '../../src/main/backend/web-browser-keys'
import { WsHost } from '../../src/main/backend/ws-host'
import { decodeFrame } from '../../src/shared/ws-protocol'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
})

function makeEcPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const jwk = publicKey.export({ format: 'jwk' }) as EcPublicKeyJwk
  return { publicKey, privateKey, jwk, thumbprint: computeJwkThumbprint(jwk) }
}

const TEST_ENDPOINT_ORIGIN = 'https://workstation.tail1234.ts.net'

function signChallenge(
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  challenge: string,
  machineId: string,
  jti: string,
  endpointOrigin = TEST_ENDPOINT_ORIGIN,
): string {
  const payload = challengeSigningPayload(challenge, machineId, jti, endpointOrigin)
  return cryptoSign('sha256', Buffer.from(payload, 'utf8'), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url')
}

describe('WEB_SCOPES and Labs flag', () => {
  it('grants chat only and denies admin, terminal, hub, and web-access channels', () => {
    expect(WEB_SCOPES).toEqual(['chat'])
    expect(isChannelAllowed(WEB_SCOPES, 'app:get-projects')).toBe(true)
    expect(isChannelAllowed(WEB_SCOPES, 'provider:send-message')).toBe(true)
    expect(isChannelAllowed(WEB_SCOPES, 'terminal:create')).toBe(false)
    expect(isChannelAllowed(WEB_SCOPES, 'project-clone:clone')).toBe(false)
    expect(isChannelAllowed(WEB_SCOPES, 'mobile-pairing:devices')).toBe(false)
    expect(isChannelAllowed(WEB_SCOPES, 'source-control:status')).toBe(false)
    expect(isChannelAllowed(WEB_SCOPES, 'agent-secret:answer')).toBe(false)
    expect(isChannelAllowed(WEB_SCOPES, 'bridge:status')).toBe(false)
    expect(isChannelAllowed(WEB_SCOPES, 'storage:summary')).toBe(false)
    expect(isChannelAllowed(WEB_SCOPES, 'worktree-manager:remove')).toBe(false)
    expect(isChannelAllowed(WEB_SCOPES, 'hub-remote:describe')).toBe(false)
    expect(isChannelAllowed(WEB_SCOPES, 'chat-move:start')).toBe(false)
    expect(isChannelAllowed(WEB_SCOPES, 'peer-pairing:create-card')).toBe(false)
    expect(isChannelAllowed(WEB_SCOPES, 'web-access:approve-browser')).toBe(false)
    expect(isChannelAllowed(WEB_SCOPES, 'web-access:status')).toBe(false)
    expect(isChannelAllowed(LAPTOP_DEFAULT_SCOPES, 'web-access:approve-browser')).toBe(false)
    expect(isChannelAllowed(LAPTOP_DEFAULT_SCOPES, 'web-access:status')).toBe(false)
  })

  it('protects webBroker.* and machine.peerSessions settings from non-admin reads and writes', () => {
    expect(ADMIN_ONLY_SETTING_FAMILIES).toContain('webBroker.')
    expect(ADMIN_ONLY_SETTING_FAMILIES).toContain('machine.peerSessions')
    expect(isSettingReadAllowed(WEB_SCOPES, 'webBroker.origin')).toBe(false)
    expect(isSettingWriteAllowed(WEB_SCOPES, 'webBroker.enabled')).toBe(false)
    expect(isSettingReadAllowed(WEB_SCOPES, 'webBroker.jwks')).toBe(false)
    expect(isSettingWriteAllowed(WEB_SCOPES, 'webBroker.requireApproval')).toBe(false)
    expect(isSettingReadAllowed(WEB_SCOPES, 'machine.peerSessions')).toBe(false)
    expect(isSettingWriteAllowed(WEB_SCOPES, 'machine.peerSessions')).toBe(false)
    expect(isSettingReadAllowed(LAPTOP_DEFAULT_SCOPES, 'webBroker.origin')).toBe(false)
    expect(isSettingWriteAllowed(LAPTOP_DEFAULT_SCOPES, 'webBroker.enabled')).toBe(false)
  })

  it('keeps labs.web_client off by default and turns on via setting or env', () => {
    const store = new Map<string, string>()
    const read = (k: string) => store.get(k) ?? null
    expect(labsFlagOn('web_client', {}, read)).toBe(false)
    expect(labsFlagOn('web_client', { SB_WEB_CLIENT: '1' }, read)).toBe(true)
    store.set('labs.web_client', 'true')
    expect(labsFlagOn('web_client', {}, read)).toBe(true)
  })
})

describe('Origin allowlist', () => {
  it('allows web.switchboard.tn07.dev and rejects unknown, null, or spoofed origins', () => {
    expect(isOriginAllowed('https://web.switchboard.tn07.dev', DEFAULT_WEB_ALLOWED_ORIGINS)).toBe(true)
    expect(isOriginAllowed('https://web.switchboard.tn07.dev.evil.com', DEFAULT_WEB_ALLOWED_ORIGINS)).toBe(false)
    expect(isOriginAllowed('http://web.switchboard.tn07.dev', DEFAULT_WEB_ALLOWED_ORIGINS)).toBe(false)
    expect(isOriginAllowed('https://evil.example', DEFAULT_WEB_ALLOWED_ORIGINS)).toBe(false)
    expect(isOriginAllowed(undefined, DEFAULT_WEB_ALLOWED_ORIGINS)).toBe(false)
    expect(isOriginAllowed('null', DEFAULT_WEB_ALLOWED_ORIGINS)).toBe(false)
    expect(isOriginAllowed('http://localhost:5174', [...DEFAULT_WEB_ALLOWED_ORIGINS, 'http://localhost:5174'])).toBe(
      true,
    )
  })
})

describe('verifyWebTicket', () => {
  it('accepts a valid 60s key-bound ticket and rejects replay of the same jti', () => {
    const broker = makeEcPair()
    const browser = makeEcPair()
    const nowSec = Math.floor(Date.now() / 1000)
    const jti = 'jti-unique-1'
    const challenge = 'nonce-abc-123'
    const machineId = 'machine-1'
    const ticket = signWebTicketForTest(
      {
        sub: 'google-sub-owner',
        machineId,
        browserKeyId: browser.thumbprint,
        jti,
        iat: nowSec,
        exp: nowSec + 60,
        scopes: ['chat'],
      },
      broker.privateKey,
      'broker-key-1',
    )
    const sig = signChallenge(browser.privateKey, challenge, machineId, jti)
    const replayCache = new JtiReplayCache()
    const jwks = [{ ...broker.jwk, kid: 'broker-key-1' }]

    const first = verifyWebTicket({
      ticket,
      browserPublicKeyJwk: browser.jwk,
      challenge,
      challengeSig: sig,
      expectedMachineId: machineId,
      expectedEndpointOrigin: TEST_ENDPOINT_ORIGIN,
      brokerKeys: jwks,
      replayCache,
      nowMs: nowSec * 1000 + 1_000,
    })
    expect(first.ok).toBe(true)
    if (first.ok) {
      expect(first.browserKeyId).toBe(browser.thumbprint)
      expect(first.scopes).toEqual(['chat'])
    }

    // Replaying the same jti MUST fail even with a fresh challenge signature.
    const replay = verifyWebTicket({
      ticket,
      browserPublicKeyJwk: browser.jwk,
      challenge,
      challengeSig: sig,
      expectedMachineId: machineId,
      expectedEndpointOrigin: TEST_ENDPOINT_ORIGIN,
      brokerKeys: jwks,
      replayCache,
      nowMs: nowSec * 1000 + 2_000,
    })
    expect(replay.ok).toBe(false)
    if (!replay.ok) expect(replay.error).toMatch(/replay|used/i)
  })

  it('rejects a relayed challenge signature signed for a different endpoint origin (Finding 1)', () => {
    const broker = makeEcPair()
    const browser = makeEcPair()
    const nowSec = Math.floor(Date.now() / 1000)
    const jti = 'jti-relay-1'
    const challenge = 'nonce-relay-1'
    const machineId = 'machine-1'
    const ticket = signWebTicketForTest(
      {
        sub: 'google-sub-owner',
        machineId,
        browserKeyId: browser.thumbprint,
        jti,
        iat: nowSec,
        exp: nowSec + 60,
        scopes: ['chat'],
      },
      broker.privateKey,
      'broker-key-1',
    )
    // Browser dialled a compromised broker's attacker URL instead of the real machine's Tailscale URL.
    const attackerSig = signChallenge(browser.privateKey, challenge, machineId, jti, 'https://attacker.tail1234.ts.net')
    const relayed = verifyWebTicket({
      ticket,
      browserPublicKeyJwk: browser.jwk,
      challenge,
      challengeSig: attackerSig,
      expectedMachineId: machineId,
      expectedEndpointOrigin: 'https://real-machine.tail1234.ts.net',
      brokerKeys: [{ ...broker.jwk, kid: 'broker-key-1' }],
      replayCache: new JtiReplayCache(),
      nowMs: nowSec * 1000 + 1_000,
    })
    expect(relayed.ok).toBe(false)
    expect(normalizeEndpointOrigin('wss://Real-Machine.Tail1234.ts.net/?auth=frame')).toBe(
      'https://real-machine.tail1234.ts.net',
    )
  })

  it('rejects expired tickets, wrong machineId, wrong browser key, bad challenge sig, and elevated scopes', () => {
    const broker = makeEcPair()
    const otherBroker = makeEcPair()
    const browser = makeEcPair()
    const attacker = makeEcPair()
    const nowSec = Math.floor(Date.now() / 1000)
    const jwks = [{ ...broker.jwk, kid: 'k1' }]

    const make = (overrides: Partial<WebTicketPayload>, signer = broker.privateKey) => {
      const payload: WebTicketPayload = {
        sub: 'owner',
        machineId: 'machine-1',
        browserKeyId: browser.thumbprint,
        jti: `jti-${Math.random()}`,
        iat: nowSec,
        exp: nowSec + 60,
        scopes: ['chat'],
        ...overrides,
      }
      const ticket = signWebTicketForTest(payload, signer, 'k1')
      const sig = signChallenge(browser.privateKey, 'chal', payload.machineId, payload.jti)
      return { ticket, sig, payload }
    }

    // 1. Expired ticket
    const expired = make({ iat: nowSec - 120, exp: nowSec - 1 })
    expect(
      verifyWebTicket({
        ticket: expired.ticket,
        browserPublicKeyJwk: browser.jwk,
        challenge: 'chal',
        challengeSig: expired.sig,
        expectedMachineId: 'machine-1',
        expectedEndpointOrigin: TEST_ENDPOINT_ORIGIN,
        brokerKeys: jwks,
        replayCache: new JtiReplayCache(),
        nowMs: nowSec * 1000,
      }).ok,
    ).toBe(false)

    // 2. Wrong broker key
    const forged = make({}, otherBroker.privateKey)
    expect(
      verifyWebTicket({
        ticket: forged.ticket,
        browserPublicKeyJwk: browser.jwk,
        challenge: 'chal',
        challengeSig: forged.sig,
        expectedMachineId: 'machine-1',
        expectedEndpointOrigin: TEST_ENDPOINT_ORIGIN,
        brokerKeys: jwks,
        replayCache: new JtiReplayCache(),
        nowMs: nowSec * 1000,
      }).ok,
    ).toBe(false)

    // 3. Wrong machineId
    const wrongMachine = make({ machineId: 'machine-2' })
    expect(
      verifyWebTicket({
        ticket: wrongMachine.ticket,
        browserPublicKeyJwk: browser.jwk,
        challenge: 'chal',
        challengeSig: wrongMachine.sig,
        expectedMachineId: 'machine-1',
        expectedEndpointOrigin: TEST_ENDPOINT_ORIGIN,
        brokerKeys: jwks,
        replayCache: new JtiReplayCache(),
        nowMs: nowSec * 1000,
      }).ok,
    ).toBe(false)

    // 4. Elevated scopes (admin / terminal / hub) rejected regardless of valid signature
    for (const badScopes of [['chat', 'admin'], ['terminal'], ['hub'], ['chat', 'pr-write']] as const) {
      const elevated = make({ scopes: [...badScopes] })
      const res = verifyWebTicket({
        ticket: elevated.ticket,
        browserPublicKeyJwk: browser.jwk,
        challenge: 'chal',
        challengeSig: elevated.sig,
        expectedMachineId: 'machine-1',
        expectedEndpointOrigin: TEST_ENDPOINT_ORIGIN,
        brokerKeys: jwks,
        replayCache: new JtiReplayCache(),
        nowMs: nowSec * 1000,
      })
      expect(res.ok).toBe(false)
    }

    // 5. Challenge signed by attacker's private key instead of browser's key
    const good = make({})
    const attackerSig = signChallenge(attacker.privateKey, 'chal', 'machine-1', good.payload.jti)
    expect(
      verifyWebTicket({
        ticket: good.ticket,
        browserPublicKeyJwk: browser.jwk,
        challenge: 'chal',
        challengeSig: attackerSig,
        expectedMachineId: 'machine-1',
        expectedEndpointOrigin: TEST_ENDPOINT_ORIGIN,
        brokerKeys: jwks,
        replayCache: new JtiReplayCache(),
        nowMs: nowSec * 1000,
      }).ok,
    ).toBe(false)

    // 6. TTL exceeding maximum (e.g. 1 hour ticket)
    const longLived = make({ exp: nowSec + 3600 })
    expect(
      verifyWebTicket({
        ticket: longLived.ticket,
        browserPublicKeyJwk: browser.jwk,
        challenge: 'chal',
        challengeSig: longLived.sig,
        expectedMachineId: 'machine-1',
        expectedEndpointOrigin: TEST_ENDPOINT_ORIGIN,
        brokerKeys: jwks,
        replayCache: new JtiReplayCache(),
        nowMs: nowSec * 1000,
      }).ok,
    ).toBe(false)
  })
})

describe('WsHost web auth integration', () => {
  function setupWebWsHost(opts?: { requireApproval?: boolean }) {
    const broker = makeEcPair()
    const settings = new Map<string, string>()
    if (opts?.requireApproval === false) settings.set('webBroker.requireApproval', 'false')
    const revocations: string[] = []
    const browserKeys = createWebBrowserKeyStore({
      getSetting: (k) => settings.get(k) ?? null,
      setSetting: (k, v) => settings.set(k, v),
      onSessionRevoked: (id) => revocations.push(id),
    })
    const replayCache = new JtiReplayCache()
    const machineId = 'install-machine-1'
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
        const verified = verifyWebTicket({
          ticket: input.ticket,
          browserPublicKeyJwk: input.browserPublicKeyJwk,
          challenge: input.challenge,
          challengeSig: input.challengeSig,
          expectedMachineId: machineId,
          expectedEndpointOrigin: TEST_ENDPOINT_ORIGIN,
          brokerKeys: [{ ...broker.jwk, kid: 'k1' }],
          replayCache,
        })
        if (!verified.ok) return { status: 'rejected', error: verified.error }
        return browserKeys.authorizeBrowserKey({
          browserKeyId: verified.browserKeyId,
          device: input.device,
          address: input.address,
        })
      },
    })
    host.handle('app:ping-test', () => 'pong')
    host.handle('terminal:create', () => 'should-not-run')
    cleanups.push(() => {
      host.dispose()
      wss.close()
    })
    return { wss, host, broker, browserKeys, machineId, revocations }
  }

  it('rejects connections from disallowed Origin during HTTP upgrade', async () => {
    const { wss } = setupWebWsHost()
    await new Promise<void>((resolve) => wss.on('listening', () => resolve()))
    const port = (wss.address() as AddressInfo).port

    const result = await new Promise<'opened' | 'rejected'>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/?auth=frame`, {
        headers: { Origin: 'https://evil.example' },
      })
      ws.on('open', () => {
        ws.close()
        resolve('opened')
      })
      ws.on('error', () => resolve('rejected'))
      ws.on('unexpected-response', () => resolve('rejected'))
    })
    expect(result).toBe('rejected')
  })

  it('requires per-machine browser approval by default, then allows once approved and supports in-place re-auth', async () => {
    const { wss, host, broker, browserKeys, machineId } = setupWebWsHost({ requireApproval: true })
    await new Promise<void>((resolve) => wss.on('listening', () => resolve()))
    const port = (wss.address() as AddressInfo).port
    const browser = makeEcPair()

    const dialAndAuth = async (jti: string) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/?auth=frame`, {
        headers: { Origin: 'https://web.switchboard.tn07.dev' },
      })
      cleanups.push(() => ws.close())
      const frames: ReturnType<typeof decodeFrame>[] = []
      let resolveChallenge: (nonce: string) => void = () => {}
      const challengeP = new Promise<string>((r) => (resolveChallenge = r))
      let resolveAuthed: (
        frame: Extract<NonNullable<ReturnType<typeof decodeFrame>>, { k: 'authed' }>,
      ) => void = () => {}
      const authedP = new Promise<Extract<NonNullable<ReturnType<typeof decodeFrame>>, { k: 'authed' }>>(
        (r) => (resolveAuthed = r),
      )
      const closeP = new Promise<number>((r) => ws.on('close', (code) => r(code)))

      ws.on('message', (raw) => {
        const f = decodeFrame(raw.toString())
        frames.push(f)
        if (f?.k === 'challenge') resolveChallenge(f.nonce)
        if (f?.k === 'authed') resolveAuthed(f)
      })

      const nonce = await challengeP
      const nowSec = Math.floor(Date.now() / 1000)
      const ticket = signWebTicketForTest(
        {
          sub: 'owner',
          machineId,
          browserKeyId: browser.thumbprint,
          jti,
          iat: nowSec,
          exp: nowSec + 60,
          scopes: ['chat'],
        },
        broker.privateKey,
        'k1',
      )
      ws.send(
        JSON.stringify({
          k: 'auth',
          webTicket: ticket,
          browserPublicKeyJwk: browser.jwk,
          challengeSig: signChallenge(browser.privateKey, nonce, machineId, jti),
          device: { installId: 'web-browser-1234', name: 'Chrome on Mac', platform: 'web' },
        }),
      )
      const authed = await authedP
      return { ws, authed, closeP }
    }

    // Attempt 1: unknown browser -> pending approval card + close 4004
    const first = await dialAndAuth('jti-1')
    expect(first.authed.ok).toBe(false)
    if (!first.authed.ok) {
      expect(first.authed.pendingApproval?.browserKeyId).toBe(browser.thumbprint)
    }
    expect(await first.closeP).toBe(BROWSER_APPROVAL_REQUIRED_CLOSE)
    const pending = browserKeys.listPendingApprovals()
    expect(pending).toHaveLength(1)
    expect(pending[0].browserKeyId).toBe(browser.thumbprint)

    // Owner approves the browser key on the machine
    const approved = browserKeys.approveBrowserKey(browser.thumbprint)
    expect(approved).not.toBeNull()
    expect(approved?.scopes).toEqual(['chat'])
    expect(browserKeys.listPendingApprovals()).toHaveLength(0)

    // Attempt 2: approved browser -> authenticates with WEB_SCOPES=['chat'] and can call chat channels
    const second = await dialAndAuth('jti-2')
    expect(second.authed.ok).toBe(true)
    if (second.authed.ok) {
      expect(second.authed.scopes).toEqual(['chat'])
      expect(second.authed.nextChallenge).toBeTruthy()
      expect(second.authed.sessionExpiresAt).toBeGreaterThan(Date.now())
    }

    const rpc = (id: number, ch: string) =>
      new Promise<{ ok: boolean; result?: unknown; error?: string }>((resolve) => {
        const handler = (raw: WebSocket.RawData) => {
          const f = decodeFrame(raw.toString())
          if (f?.k === 'res' && f.id === id) {
            second.ws.off('message', handler)
            resolve(f)
          }
        }
        second.ws.on('message', handler)
        second.ws.send(JSON.stringify({ k: 'req', id, ch, args: [] }))
      })

    expect(await rpc(1, 'app:ping-test')).toMatchObject({ ok: true, result: 'pong' })
    expect(await rpc(2, 'terminal:create')).toMatchObject({ ok: false })

    // In-place re-auth using nextChallenge before 1-hour expiry succeeds without dropping the socket
    if (second.authed.ok && second.authed.nextChallenge) {
      const nextAuthedP = new Promise<Extract<NonNullable<ReturnType<typeof decodeFrame>>, { k: 'authed' }>>(
        (resolve) => {
          const handler = (raw: WebSocket.RawData) => {
            const f = decodeFrame(raw.toString())
            if (f?.k === 'authed') {
              second.ws.off('message', handler)
              resolve(f)
            }
          }
          second.ws.on('message', handler)
        },
      )
      const nowSec = Math.floor(Date.now() / 1000)
      const ticket3 = signWebTicketForTest(
        {
          sub: 'owner',
          machineId,
          browserKeyId: browser.thumbprint,
          jti: 'jti-3',
          iat: nowSec,
          exp: nowSec + 60,
          scopes: ['chat'],
        },
        broker.privateKey,
        'k1',
      )
      second.ws.send(
        JSON.stringify({
          k: 'auth',
          webTicket: ticket3,
          browserPublicKeyJwk: browser.jwk,
          challengeSig: signChallenge(browser.privateKey, second.authed.nextChallenge, machineId, 'jti-3'),
          device: { installId: 'web-browser-1234', name: 'Chrome on Mac', platform: 'web' },
        }),
      )
      const renewed = await nextAuthedP
      expect(renewed.ok).toBe(true)
    }

    // Revoking the browser session disconnects the live socket with distinct BROWSER_REVOKED_CLOSE (4005)
    if (approved) {
      expect(host.disconnectSession(approved.id)).toBe(1)
      expect(await second.closeP).toBe(BROWSER_REVOKED_CLOSE)
    }
  })

  it('closes with BROWSER_REVOKED_CLOSE (4005) on revoked browser reconnect, and 4001 on transient auth failure (Finding 2)', async () => {
    const { wss, broker, browserKeys, machineId } = setupWebWsHost({ requireApproval: false })
    await new Promise<void>((resolve) => wss.on('listening', () => resolve()))
    const port = (wss.address() as AddressInfo).port
    const browser = makeEcPair()

    const dial = async (jti: string, badTicket = false) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/?auth=frame`, {
        headers: { Origin: 'https://web.switchboard.tn07.dev' },
      })
      cleanups.push(() => ws.close())
      let resolveChal: (n: string) => void = () => {}
      const chalP = new Promise<string>((r) => (resolveChal = r))
      const closeP = new Promise<number>((r) => ws.on('close', (c) => r(c)))
      let resolveAuthed: (ok: boolean) => void = () => {}
      const authedP = new Promise<boolean>((r) => (resolveAuthed = r))
      ws.on('message', (raw) => {
        const f = decodeFrame(raw.toString())
        if (f?.k === 'challenge') resolveChal(f.nonce)
        if (f?.k === 'authed') resolveAuthed(f.ok)
      })
      const nonce = await chalP
      const nowSec = Math.floor(Date.now() / 1000)
      const ticket = badTicket
        ? 'bad.ticket.value'
        : signWebTicketForTest(
            {
              sub: 'owner',
              machineId,
              browserKeyId: browser.thumbprint,
              jti,
              iat: nowSec,
              exp: nowSec + 60,
              scopes: ['chat'],
            },
            broker.privateKey,
            'k1',
          )
      ws.send(
        JSON.stringify({
          k: 'auth',
          webTicket: ticket,
          browserPublicKeyJwk: browser.jwk,
          challengeSig: signChallenge(browser.privateKey, nonce, machineId, jti),
          device: { installId: 'web-browser-rev1', name: 'Safari', platform: 'web' },
        }),
      )
      return { ws, authedP, closeP }
    }

    // Transient/malformed ticket closes 4001 (retryable on web client, does NOT wipe key)
    const transient = await dial('jti-bad', true)
    expect(await transient.authedP).toBe(false)
    expect(await transient.closeP).toBe(4001)

    // Valid connect auto-approves (requireApproval: false), then revoke it in store
    const okConn = await dial('jti-ok')
    expect(await okConn.authedP).toBe(true)
    const authRes = browserKeys.authorizeBrowserKey({ browserKeyId: browser.thumbprint })
    expect(authRes.status).toBe('approved')
    okConn.ws.close()

    // Mark the stored session revoked directly and reconnect -> MUST get 4005 (BROWSER_REVOKED_CLOSE)
    expect(browserKeys.revokeBrowserKey(browser.thumbprint)).toBe(true)
    const afterRevoke = await dial('jti-after-revoke')
    expect(await afterRevoke.authedP).toBe(false)
    expect(await afterRevoke.closeP).toBe(BROWSER_REVOKED_CLOSE)
  })
})
