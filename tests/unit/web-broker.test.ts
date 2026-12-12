/**
 * Unit and integration tests for the Cloud Run Switchboard broker (`services/broker/`):
 *  - /health endpoint (never /healthz) and JWKS publication
 *  - Google OIDC login (PKCE + state) and callback with owner `sub` allowlist enforcement
 *  - HttpOnly/Secure/SameSite=Lax signed session cookie + CSRF header enforcement
 *  - Machine ECDSA P-256 enrollment start, owner confirmation, signed heartbeats, Tailscale route check
 *  - 60-second key-bound ticket minting verified end-to-end by machine-side `verifyWebTicket`
 *  - Rate limiting honoring CF-Connecting-IP only when X-SB-Edge matches the Worker edge secret
 */
import { describe, it, expect, afterEach } from 'vitest'
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import {
  challengeSigningPayload,
  machineEnrollSigningPayload,
  machineHeartbeatSigningPayload,
  type EcPublicKeyJwk,
} from '../../src/shared/web-auth'
import { JtiReplayCache, computeJwkThumbprint, verifyWebTicket } from '../../src/main/backend/web-ticket'
import { createBrokerServer } from '../../services/broker/src/app'
import { MemoryBrokerStore } from '../../services/broker/src/store'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn()
})

function makeEcPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const jwk = publicKey.export({ format: 'jwk' }) as EcPublicKeyJwk
  const spkiBase64 = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const privatePem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
  return { publicKey, privateKey, jwk, spkiBase64, privatePem }
}

async function startTestBroker(opts?: {
  ownerSubs?: string[]
  oidcSub?: string
  oidcEmail?: string
  edgeSecret?: string
  rateLimitMax?: number
  maxRateLimitBuckets?: number
}) {
  const signingKey = makeEcPair()
  const store = new MemoryBrokerStore()
  const server = createBrokerServer({
    store,
    config: {
      publicOrigin: 'https://web.switchboard.tn07.dev',
      oauthClientId: 'test-client-id.apps.googleusercontent.com',
      oauthClientSecret: 'test-client-secret',
      ownerSubs: opts?.ownerSubs ?? ['owner-sub-1'],
      sessionSecret: 'a-very-strong-test-session-secret-32-bytes',
      signingKeyPem: signingKey.privatePem,
      signingKeyId: 'broker-k1',
      edgeSecret: opts?.edgeSecret ?? 'edge-secret-test',
      rateLimitMaxPerMinute: opts?.rateLimitMax ?? 100,
      maxRateLimitBuckets: opts?.maxRateLimitBuckets,
    },
    exchangeGoogleCode: async () => ({
      sub: opts?.oidcSub ?? 'owner-sub-1',
      email: opts?.oidcEmail ?? 'owner@example.com',
      name: 'Owner',
    }),
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  const baseUrl = `http://127.0.0.1:${port}`
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return { baseUrl, store, signingKey }
}

async function signInAsOwner(baseUrl: string): Promise<string> {
  const loginRes = await fetch(`${baseUrl}/api/auth/login`, { redirect: 'manual' })
  expect(loginRes.status).toBe(302)
  const loc = new URL(loginRes.headers.get('location')!)
  const state = loc.searchParams.get('state')!
  expect(loc.searchParams.get('code_challenge_method')).toBe('S256')
  expect(loc.searchParams.get('redirect_uri')).toBe('https://web.switchboard.tn07.dev/api/auth/callback')

  const cbRes = await fetch(`${baseUrl}/api/auth/callback?code=fake-code&state=${encodeURIComponent(state)}`, {
    redirect: 'manual',
  })
  expect(cbRes.status).toBe(302)
  const setCookie = cbRes.headers.get('set-cookie') ?? ''
  expect(setCookie).toContain('HttpOnly')
  expect(setCookie).toContain('Secure')
  expect(setCookie).toContain('SameSite=Lax')
  return setCookie.split(';')[0]
}

describe('Cloud Run broker service', () => {
  it('serves /health and publishes ES256 JWKS at /api/jwks.json', async () => {
    const { baseUrl } = await startTestBroker()
    const health = await fetch(`${baseUrl}/health`)
    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({ ok: true })

    const jwksRes = await fetch(`${baseUrl}/api/jwks.json`)
    expect(jwksRes.status).toBe(200)
    const jwks = (await jwksRes.json()) as { keys: EcPublicKeyJwk[] }
    expect(jwks.keys).toHaveLength(1)
    expect(jwks.keys[0]).toMatchObject({ kty: 'EC', crv: 'P-256', kid: 'broker-k1', alg: 'ES256' })
    expect('d' in jwks.keys[0]).toBe(false)
  })

  it('rejects non-allowlisted Google accounts before creating a session', async () => {
    const { baseUrl } = await startTestBroker({ ownerSubs: ['owner-sub-1'], oidcSub: 'intruder-sub-999' })
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, { redirect: 'manual' })
    const state = new URL(loginRes.headers.get('location')!).searchParams.get('state')!
    const cbRes = await fetch(`${baseUrl}/api/auth/callback?code=ok&state=${encodeURIComponent(state)}`, {
      redirect: 'manual',
    })
    expect(cbRes.status).toBe(403)
    expect(cbRes.headers.get('set-cookie')).toBeNull()
  })

  it('enforces CSRF header on mutating routes and revokes sessions on logout', async () => {
    const { baseUrl } = await startTestBroker()
    const cookie = await signInAsOwner(baseUrl)

    const me = await fetch(`${baseUrl}/api/me`, { headers: { Cookie: cookie } })
    expect(await me.json()).toMatchObject({ authenticated: true, user: { sub: 'owner-sub-1' } })

    // Missing X-SB-Requested-With -> 403
    const badLogout = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookie },
    })
    expect(badLogout.status).toBe(403)

    // With header -> revokes session
    const okLogout = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-SB-Requested-With': '1' },
    })
    expect(okLogout.status).toBe(200)

    const after = await fetch(`${baseUrl}/api/me`, { headers: { Cookie: cookie } })
    expect(await after.json()).toEqual({ authenticated: false })
  })

  it('enrolls a machine via signed request, accepts signed Tailscale heartbeats, and mints tickets verified locally', async () => {
    const { baseUrl } = await startTestBroker()
    const cookie = await signInAsOwner(baseUrl)
    const machine = makeEcPair()
    const browser = makeEcPair()
    const installId = 'machine-install-abc123'
    const ts = Date.now()

    // 1. Machine starts enrollment with ECDSA P-256 signature
    const enrollSig = cryptoSign(
      'sha256',
      Buffer.from(machineEnrollSigningPayload(installId, ts, machine.spkiBase64), 'utf8'),
      { key: machine.privateKey, dsaEncoding: 'ieee-p1363' },
    ).toString('base64')
    const startRes = await fetch(`${baseUrl}/api/machines/enroll/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        installId,
        publicKeySpki: machine.spkiBase64,
        label: 'Workstation',
        kind: 'desktop',
        alwaysOn: false,
        ts,
        signature: enrollSig,
      }),
    })
    expect(startRes.status).toBe(200)
    const { code } = (await startRes.json()) as { code: string; fingerprint: string; expiresAt: number }
    expect(code).toMatch(/^[A-Z0-9-]+$/)

    // 2. Signed-in owner confirms the 5-minute code
    const confirmRes = await fetch(`${baseUrl}/api/machines/enroll/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-SB-Requested-With': '1' },
      body: JSON.stringify({ code }),
    })
    expect(confirmRes.status).toBe(200)

    // 3. Machine sends signed heartbeat with Tailscale HTTPS route (non-ts.net routes rejected)
    const hbTs = Date.now()
    const badRoutes = [{ kind: 'tailscale-https' as const, url: 'https://evil.example.com' }]
    const badHbSig = cryptoSign(
      'sha256',
      Buffer.from(machineHeartbeatSigningPayload(installId, hbTs, badRoutes), 'utf8'),
      { key: machine.privateKey, dsaEncoding: 'ieee-p1363' },
    ).toString('base64')
    const badHbRes = await fetch(`${baseUrl}/api/machines/heartbeat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        installId,
        label: 'Workstation',
        kind: 'desktop',
        alwaysOn: false,
        routes: badRoutes,
        ts: hbTs,
        signature: badHbSig,
      }),
    })
    expect(badHbRes.status).toBe(400)

    const goodRoutes = [{ kind: 'tailscale-https' as const, url: 'https://workstation.tail1234.ts.net' }]
    const goodHbSig = cryptoSign(
      'sha256',
      Buffer.from(machineHeartbeatSigningPayload(installId, hbTs, goodRoutes), 'utf8'),
      { key: machine.privateKey, dsaEncoding: 'ieee-p1363' },
    ).toString('base64')
    const goodHbRes = await fetch(`${baseUrl}/api/machines/heartbeat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        installId,
        label: 'Workstation',
        kind: 'desktop',
        alwaysOn: false,
        routes: goodRoutes,
        ts: hbTs,
        signature: goodHbSig,
      }),
    })
    expect(goodHbRes.status).toBe(200)

    // 4. Owner lists machines
    const listRes = await fetch(`${baseUrl}/api/machines`, { headers: { Cookie: cookie } })
    expect(listRes.status).toBe(200)
    const { machines } = (await listRes.json()) as {
      machines: Array<{ installId: string; label: string; routes: Array<{ url: string }> }>
    }
    expect(machines).toHaveLength(1)
    expect(machines[0].routes[0].url).toBe('https://workstation.tail1234.ts.net')

    // 5. Owner mints a 60-second key-bound ticket and machine verifies it locally against broker JWKS
    const ticketRes = await fetch(`${baseUrl}/api/tickets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-SB-Requested-With': '1' },
      body: JSON.stringify({ machineId: installId, browserPublicKeyJwk: browser.jwk }),
    })
    expect(ticketRes.status).toBe(200)
    const { ticket, browserKeyId } = (await ticketRes.json()) as { ticket: string; browserKeyId: string }
    expect(browserKeyId).toBe(computeJwkThumbprint(browser.jwk))

    const jwks = ((await (await fetch(`${baseUrl}/api/jwks.json`)).json()) as { keys: EcPublicKeyJwk[] }).keys
    const payload = JSON.parse(Buffer.from(ticket.split('.')[1], 'base64url').toString('utf8')) as { jti: string }
    const challenge = 'random-machine-nonce'
    const endpointOrigin = 'https://workstation.tail1234.ts.net'
    const challengeSig = cryptoSign(
      'sha256',
      Buffer.from(challengeSigningPayload(challenge, installId, payload.jti, endpointOrigin), 'utf8'),
      { key: browser.privateKey, dsaEncoding: 'ieee-p1363' },
    ).toString('base64url')

    const verified = verifyWebTicket({
      ticket,
      browserPublicKeyJwk: browser.jwk,
      challenge,
      challengeSig,
      expectedMachineId: installId,
      expectedEndpointOrigin: endpointOrigin,
      brokerKeys: jwks,
      replayCache: new JtiReplayCache(),
    })
    expect(verified).toMatchObject({ ok: true, sub: 'owner-sub-1', machineId: installId, scopes: ['chat'] })
  })

  it('evicts oldest rate-limit buckets instead of clearing all active buckets (Finding 4)', async () => {
    const { baseUrl } = await startTestBroker({
      edgeSecret: 'real-edge-secret',
      rateLimitMax: 1,
      maxRateLimitBuckets: 3,
    })
    const hit = (ip: string) =>
      fetch(`${baseUrl}/api/me`, {
        headers: { 'CF-Connecting-IP': ip, 'X-SB-Edge': 'real-edge-secret' },
      })

    // Fill 3 buckets: ip1 (oldest), ip2, ip3 (newest)
    expect((await hit('10.0.0.1')).status).toBe(200)
    expect((await hit('10.0.0.2')).status).toBe(200)
    expect((await hit('10.0.0.3')).status).toBe(200)
    // Add 4th IP -> should evict only the oldest (ip1), NOT clear ip3!
    expect((await hit('10.0.0.4')).status).toBe(200)
    expect((await hit('10.0.0.3')).status).toBe(429)
    expect((await hit('10.0.0.1')).status).toBe(200)
  })

  it('refuses overwriting an existing machine publicKeySpki on enroll/confirm unless deleted or replace=true (Finding 5)', async () => {
    const { baseUrl } = await startTestBroker()
    const cookie = await signInAsOwner(baseUrl)
    const machineA = makeEcPair()
    const machineB = makeEcPair()
    const installId = 'machine-conflict-1'

    const startEnroll = async (pair: ReturnType<typeof makeEcPair>) => {
      const ts = Date.now()
      const sig = cryptoSign(
        'sha256',
        Buffer.from(machineEnrollSigningPayload(installId, ts, pair.spkiBase64), 'utf8'),
        { key: pair.privateKey, dsaEncoding: 'ieee-p1363' },
      ).toString('base64')
      const res = await fetch(`${baseUrl}/api/machines/enroll/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          installId,
          publicKeySpki: pair.spkiBase64,
          label: 'Mac',
          kind: 'desktop',
          alwaysOn: false,
          ts,
          signature: sig,
        }),
      })
      return ((await res.json()) as { code: string }).code
    }

    // Enroll machineA
    const codeA = await startEnroll(machineA)
    const confirmA = await fetch(`${baseUrl}/api/machines/enroll/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-SB-Requested-With': '1' },
      body: JSON.stringify({ code: codeA }),
    })
    expect(confirmA.status).toBe(200)

    // Attempt to enroll machineB under the same installId without replace: true -> 409 Conflict
    const codeB1 = await startEnroll(machineB)
    const conflict = await fetch(`${baseUrl}/api/machines/enroll/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-SB-Requested-With': '1' },
      body: JSON.stringify({ code: codeB1 }),
    })
    expect(conflict.status).toBe(409)

    // Explicit replace: true by the same owner succeeds
    const codeB2 = await startEnroll(machineB)
    const replaced = await fetch(`${baseUrl}/api/machines/enroll/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-SB-Requested-With': '1' },
      body: JSON.stringify({ code: codeB2, replace: true }),
    })
    expect(replaced.status).toBe(200)
  })

  it('ignores spoofed CF-Connecting-IP without matching X-SB-Edge secret', async () => {
    const { baseUrl } = await startTestBroker({ edgeSecret: 'real-edge-secret', rateLimitMax: 2 })
    // Two requests with different spoofed CF-Connecting-IPs but NO edge secret share 127.0.0.1 bucket
    expect((await fetch(`${baseUrl}/api/me`, { headers: { 'CF-Connecting-IP': '1.1.1.1' } })).status).toBe(200)
    expect((await fetch(`${baseUrl}/api/me`, { headers: { 'CF-Connecting-IP': '2.2.2.2' } })).status).toBe(200)
    expect((await fetch(`${baseUrl}/api/me`, { headers: { 'CF-Connecting-IP': '3.3.3.3' } })).status).toBe(429)

    // With valid X-SB-Edge secret, a new CF-Connecting-IP gets its own bucket
    const trusted = await fetch(`${baseUrl}/api/me`, {
      headers: { 'CF-Connecting-IP': '4.4.4.4', 'X-SB-Edge': 'real-edge-secret' },
    })
    expect(trusted.status).toBe(200)
  })
})
