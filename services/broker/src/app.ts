/**
 * Stateless Cloud Run broker HTTP server for the Switchboard web client.
 *
 * Responsibilities:
 * - `/health` liveness probe (never `/healthz`, which Cloud Run reserves).
 * - `/api/jwks.json` and `/.well-known/jwks.json` ES256 public key for machines.
 * - Google OIDC Authorization Code + PKCE sign-in restricted to `ownerSubs`.
 * - `HttpOnly; Secure; SameSite=Lax` HMAC-signed session cookie (7-day idle, revocable).
 * - CSRF protection (`X-SB-Requested-With: 1`) on all mutating authenticated routes.
 * - ECDSA P-256 machine enrollment, confirmation, signed sparse heartbeats
 *   (Tailscale HTTPS `*.ts.net` routes only in v1), and machine discovery.
 * - 60-second ES256 key-bound ticket minting (`scopes: ['chat']`, never in URLs).
 */
import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  randomUUID,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { BrokerConfig } from './config.ts'
import type { BrokerMachineRecord, BrokerRouteRecord, BrokerSessionRecord, BrokerStore } from './store.ts'

const SESSION_COOKIE_NAME = 'sb_web_session'
const SESSION_IDLE_MS = 7 * 24 * 60 * 60_000
const OIDC_STATE_TTL_MS = 10 * 60_000
const ENROLL_CODE_TTL_MS = 5 * 60_000
const SIGNATURE_SKEW_MS = 5 * 60_000
const TICKET_TTL_SEC = 60
const MAX_BODY_BYTES = 64 * 1024

export interface OidcUserInfo {
  sub: string
  email: string
  name: string
}

export interface CreateBrokerServerOptions {
  config: BrokerConfig
  store: BrokerStore
  now?: () => number
  /** Override for tests; production exchanges authorization code at Google OAuth2 token + userinfo endpoints. */
  exchangeGoogleCode?: (params: {
    code: string
    codeVerifier: string
    redirectUri: string
    clientId: string
    clientSecret: string
  }) => Promise<OidcUserInfo>
}

interface EcPublicJwk {
  kty: 'EC'
  crv: 'P-256'
  x: string
  y: string
  kid?: string
  alg?: string
  use?: string
}

function parseEcPublicJwk(raw: unknown): EcPublicJwk | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const v = raw as Record<string, unknown>
  if (v.kty !== 'EC' || v.crv !== 'P-256') return null
  if (typeof v.x !== 'string' || typeof v.y !== 'string') return null
  if (v.x.length < 20 || v.x.length > 128 || v.y.length < 20 || v.y.length > 128) return null
  if ('d' in v && v.d !== undefined) return null
  return { kty: 'EC', crv: 'P-256', x: v.x, y: v.y }
}

function computeJwkThumbprint(jwk: EcPublicJwk): string {
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })
  return createHash('sha256').update(canonical, 'utf8').digest('base64url')
}

function spkiFingerprint(publicKeySpkiBase64: string): string {
  return createHash('sha256').update(Buffer.from(publicKeySpkiBase64, 'base64')).digest('hex').slice(0, 16)
}

function isAllowedTailscaleHttpsRoute(url: string): boolean {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:') return false
    if (!parsed.hostname.endsWith('.ts.net')) return false
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false
    return true
  } catch {
    return false
  }
}

function verifyMachineSignature(publicKeySpkiBase64: string, payload: string, signatureBase64: string): boolean {
  try {
    const key = createPublicKey({
      key: Buffer.from(publicKeySpkiBase64, 'base64'),
      format: 'der',
      type: 'spki',
    })
    const sig = Buffer.from(signatureBase64, 'base64')
    if (sig.length !== 64) return false
    return cryptoVerify('sha256', Buffer.from(payload, 'utf8'), { key, dsaEncoding: 'ieee-p1363' }, sig)
  } catch {
    return false
  }
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  return bufA.length === bufB.length && bufA.length > 0 && timingSafeEqual(bufA, bufB)
}

function signCookieValue(sessionId: string, secret: string): string {
  const mac = createHmac('sha256', secret).update(sessionId, 'utf8').digest('base64url')
  return `${sessionId}.${mac}`
}

function verifyCookieValue(raw: string | undefined, secret: string): string | null {
  if (!raw) return null
  const dot = raw.indexOf('.')
  if (dot <= 0) return null
  const sessionId = raw.slice(0, dot)
  const expected = signCookieValue(sessionId, secret)
  return safeEqual(raw, expected) ? sessionId : null
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!header) return out
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim()
    const val = part.slice(idx + 1).trim()
    out[key] = decodeURIComponent(val)
  }
  return out
}

function signEs256Jwt(payload: Record<string, unknown>, privateKey: KeyObject, kid: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const input = `${header}.${body}`
  const sig = cryptoSign('sha256', Buffer.from(input, 'utf8'), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url')
  return `${input}.${sig}`
}

function formatEnrollCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const bytes = randomBytes(8)
  let raw = ''
  for (let i = 0; i < 8; i++) raw += alphabet[bytes[i] % alphabet.length]
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}`
}

async function defaultExchangeGoogleCode(params: {
  code: string
  codeVerifier: string
  redirectUri: string
  clientId: string
  clientSecret: string
}): Promise<OidcUserInfo> {
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: params.code,
      code_verifier: params.codeVerifier,
      redirect_uri: params.redirectUri,
      client_id: params.clientId,
      client_secret: params.clientSecret,
    }),
  })
  if (!tokenRes.ok) throw new Error(`Google token exchange failed (${tokenRes.status})`)
  const tokenData = (await tokenRes.json()) as { access_token?: string }
  if (!tokenData.access_token) throw new Error('Google token response missing access_token')

  const userRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { Authorization: `Bearer ${tokenData.access_token}` },
  })
  if (!userRes.ok) throw new Error(`Google userinfo failed (${userRes.status})`)
  const info = (await userRes.json()) as { sub?: string; email?: string; name?: string; email_verified?: boolean }
  if (!info.sub || !info.email) throw new Error('Google userinfo missing sub or email')
  return { sub: info.sub, email: info.email, name: info.name ?? info.email }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > MAX_BODY_BYTES) throw new Error('PAYLOAD_TOO_LARGE')
    chunks.push(buf)
  }
  if (total === 0) return {}
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(payload)
}

function publicMachineView(m: BrokerMachineRecord) {
  return {
    installId: m.installId,
    label: m.label,
    kind: m.kind,
    alwaysOn: m.alwaysOn,
    routes: m.routes,
    fingerprint: m.fingerprint,
    enrolledAt: m.enrolledAt,
    lastSeenAt: m.lastSeenAt,
  }
}

export function createBrokerServer(options: CreateBrokerServerOptions): Server {
  const { config, store } = options
  const now = options.now ?? Date.now
  const exchangeGoogleCode = options.exchangeGoogleCode ?? defaultExchangeGoogleCode
  const signingPrivateKey = createPrivateKey(config.signingKeyPem)
  const signingPublicKey = createPublicKey(signingPrivateKey)
  const publicJwkRaw = signingPublicKey.export({ format: 'jwk' }) as EcPublicJwk
  const jwksPayload = {
    keys: [
      {
        kty: 'EC',
        crv: 'P-256',
        x: publicJwkRaw.x,
        y: publicJwkRaw.y,
        kid: config.signingKeyId,
        alg: 'ES256',
        use: 'sig',
      },
    ],
  }

  const rateLimitMax = config.rateLimitMaxPerMinute ?? 120
  const maxRateLimitBuckets = Math.max(1, config.maxRateLimitBuckets ?? 5000)
  const rateBuckets = new Map<string, { count: number; windowStart: number }>()

  function clientIpKey(req: IncomingMessage): string {
    const edgeHeader = typeof req.headers['x-sb-edge'] === 'string' ? req.headers['x-sb-edge'] : undefined
    const cfIp =
      typeof req.headers['cf-connecting-ip'] === 'string' ? req.headers['cf-connecting-ip'].trim() : undefined
    if (config.edgeSecret && edgeHeader && cfIp && safeEqual(edgeHeader, config.edgeSecret)) {
      return `cf:${cfIp}`
    }
    return `sock:${req.socket.remoteAddress ?? 'unknown'}`
  }

  function evictRateLimitBuckets(nowMs: number): void {
    // First remove expired windows; never wipe active buckets wholesale.
    for (const [k, b] of rateBuckets) {
      if (nowMs - b.windowStart >= 60_000) rateBuckets.delete(k)
    }
    // If still at capacity, evict oldest entries (Map preserves insertion order).
    while (rateBuckets.size >= maxRateLimitBuckets) {
      const oldestKey = rateBuckets.keys().next().value
      if (oldestKey === undefined) break
      rateBuckets.delete(oldestKey)
    }
  }

  function checkRateLimit(req: IncomingMessage): boolean {
    const key = clientIpKey(req)
    const nowMs = now()
    const bucket = rateBuckets.get(key)
    if (!bucket || nowMs - bucket.windowStart >= 60_000) {
      if (bucket) rateBuckets.delete(key)
      if (rateBuckets.size >= maxRateLimitBuckets) evictRateLimitBuckets(nowMs)
      rateBuckets.set(key, { count: 1, windowStart: nowMs })
      return true
    }
    if (bucket.count >= rateLimitMax) return false
    bucket.count += 1
    return true
  }

  async function authenticateRequest(req: IncomingMessage): Promise<BrokerSessionRecord | null> {
    const cookies = parseCookies(req.headers.cookie)
    const sessionId = verifyCookieValue(cookies[SESSION_COOKIE_NAME], config.sessionSecret)
    if (!sessionId) return null
    const session = await store.getSession(sessionId)
    const nowMs = now()
    if (!session || session.revokedAt !== undefined || session.expiresAt <= nowMs) return null
    if (!config.ownerSubs.includes(session.sub)) return null
    return session
  }

  function hasCsrfHeader(req: IncomingMessage): boolean {
    return req.headers['x-sb-requested-with'] === '1'
  }

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', config.publicOrigin)
      const path = url.pathname
      const method = (req.method ?? 'GET').toUpperCase()

      // /health is unauthenticated and exempt from rate limiting (Cloud Run liveness probe).
      if (method === 'GET' && path === '/health') {
        sendJson(res, 200, { ok: true, service: 'switchboard-broker' })
        return
      }

      if (!checkRateLimit(req)) {
        sendJson(res, 429, { error: 'rate limit exceeded' })
        return
      }

      if (method === 'GET' && (path === '/api/jwks.json' || path === '/.well-known/jwks.json')) {
        sendJson(res, 200, jwksPayload, { 'Cache-Control': 'public, max-age=300' })
        return
      }

      if (method === 'GET' && path === '/api/auth/login') {
        const state = randomBytes(24).toString('base64url')
        const codeVerifier = randomBytes(32).toString('base64url')
        const codeChallenge = createHash('sha256').update(codeVerifier, 'utf8').digest('base64url')
        await store.putOidcState({ state, codeVerifier, expiresAt: now() + OIDC_STATE_TTL_MS })

        const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth')
        authUrl.searchParams.set('response_type', 'code')
        authUrl.searchParams.set('client_id', config.oauthClientId)
        authUrl.searchParams.set('redirect_uri', `${config.publicOrigin}/api/auth/callback`)
        authUrl.searchParams.set('scope', 'openid email profile')
        authUrl.searchParams.set('state', state)
        authUrl.searchParams.set('code_challenge', codeChallenge)
        authUrl.searchParams.set('code_challenge_method', 'S256')
        authUrl.searchParams.set('prompt', 'select_account')

        res.writeHead(302, { Location: authUrl.toString(), 'Cache-Control': 'no-store' })
        res.end()
        return
      }

      if (method === 'GET' && path === '/api/auth/callback') {
        const code = url.searchParams.get('code')
        const state = url.searchParams.get('state')
        if (!code || !state) {
          sendJson(res, 400, { error: 'missing code or state' })
          return
        }
        const saved = await store.takeOidcState(state)
        if (!saved || saved.expiresAt <= now()) {
          sendJson(res, 400, { error: 'invalid or expired OIDC state' })
          return
        }
        const user = await exchangeGoogleCode({
          code,
          codeVerifier: saved.codeVerifier,
          redirectUri: `${config.publicOrigin}/api/auth/callback`,
          clientId: config.oauthClientId,
          clientSecret: config.oauthClientSecret,
        })
        if (!config.ownerSubs.includes(user.sub)) {
          // The owner adds a new account by putting this sub in OWNER_SUBS.
          console.warn(`[switchboard-broker] sign-in refused for sub ${user.sub}`)
          sendJson(res, 403, { error: 'this Google account is not authorized' })
          return
        }
        const nowMs = now()
        const sessionId = randomUUID()
        await store.putSession({
          id: sessionId,
          sub: user.sub,
          email: user.email,
          name: user.name,
          createdAt: nowMs,
          lastSeenAt: nowMs,
          expiresAt: nowMs + SESSION_IDLE_MS,
        })
        const cookieVal = signCookieValue(sessionId, config.sessionSecret)
        const maxAgeSec = Math.floor(SESSION_IDLE_MS / 1000)
        res.writeHead(302, {
          Location: `${config.publicOrigin}/`,
          'Cache-Control': 'no-store',
          'Set-Cookie': `${SESSION_COOKIE_NAME}=${encodeURIComponent(cookieVal)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}`,
        })
        res.end()
        return
      }

      if (method === 'GET' && path === '/api/me') {
        const session = await authenticateRequest(req)
        if (!session) {
          sendJson(res, 200, { authenticated: false })
          return
        }
        sendJson(res, 200, {
          authenticated: true,
          user: { sub: session.sub, email: session.email, name: session.name },
        })
        return
      }

      if (method === 'POST' && path === '/api/auth/logout') {
        if (!hasCsrfHeader(req)) {
          sendJson(res, 403, { error: 'missing CSRF header' })
          return
        }
        const session = await authenticateRequest(req)
        if (session) await store.revokeSession(session.id, now())
        sendJson(
          res,
          200,
          { ok: true },
          {
            'Set-Cookie': `${SESSION_COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`,
          },
        )
        return
      }

      if (method === 'POST' && path === '/api/machines/enroll/start') {
        const body = await readJsonBody(req)
        if (!body) {
          sendJson(res, 400, { error: 'invalid JSON body' })
          return
        }
        const installId = typeof body.installId === 'string' ? body.installId.trim() : ''
        const publicKeySpki = typeof body.publicKeySpki === 'string' ? body.publicKeySpki.trim() : ''
        const label = typeof body.label === 'string' ? body.label.trim().slice(0, 100) : ''
        const kind = body.kind === 'server' ? 'server' : 'desktop'
        const alwaysOn = body.alwaysOn === true
        const ts = typeof body.ts === 'number' ? body.ts : 0
        const signature = typeof body.signature === 'string' ? body.signature.trim() : ''
        if (!installId || !publicKeySpki || !label || !signature || Math.abs(now() - ts) > SIGNATURE_SKEW_MS) {
          sendJson(res, 400, { error: 'invalid enrollment payload or stale timestamp' })
          return
        }
        const signingPayload = `sb-machine-enroll-v1\n${installId}\n${ts}\n${publicKeySpki}`
        if (!verifyMachineSignature(publicKeySpki, signingPayload, signature)) {
          sendJson(res, 401, { error: 'invalid machine signature' })
          return
        }
        const code = formatEnrollCode()
        const fingerprint = spkiFingerprint(publicKeySpki)
        const expiresAt = now() + ENROLL_CODE_TTL_MS
        await store.putPendingEnroll({
          code,
          installId,
          publicKeySpki,
          fingerprint,
          label,
          kind,
          alwaysOn,
          expiresAt,
        })
        sendJson(res, 200, { code, fingerprint, expiresAt })
        return
      }

      if (method === 'POST' && path === '/api/machines/enroll/confirm') {
        if (!hasCsrfHeader(req)) {
          sendJson(res, 403, { error: 'missing CSRF header' })
          return
        }
        const session = await authenticateRequest(req)
        if (!session) {
          sendJson(res, 401, { error: 'not authenticated' })
          return
        }
        const body = await readJsonBody(req)
        const code = typeof body?.code === 'string' ? body.code.trim().toUpperCase() : ''
        if (!code) {
          sendJson(res, 400, { error: 'code is required' })
          return
        }
        const pending = await store.takePendingEnroll(code)
        const nowMs = now()
        if (!pending || pending.expiresAt <= nowMs) {
          sendJson(res, 404, { error: 'enrollment code invalid or expired' })
          return
        }
        const existing = await store.getMachine(pending.installId)
        const replace = body?.replace === true
        if (existing) {
          if (existing.ownerSub !== session.sub) {
            sendJson(res, 409, { error: 'machine installId is already enrolled by another account' })
            return
          }
          if (existing.publicKeySpki !== pending.publicKeySpki && !replace) {
            sendJson(res, 409, {
              error:
                'machine installId is already enrolled with a different device key; unlink it first or pass replace: true',
            })
            return
          }
        }
        const record: BrokerMachineRecord = {
          installId: pending.installId,
          ownerSub: session.sub,
          publicKeySpki: pending.publicKeySpki,
          fingerprint: pending.fingerprint,
          label: pending.label,
          kind: pending.kind,
          alwaysOn: pending.alwaysOn,
          routes: existing && existing.publicKeySpki === pending.publicKeySpki ? existing.routes : [],
          enrolledAt: nowMs,
          lastSeenAt: nowMs,
        }
        await store.putMachine(record)
        sendJson(res, 200, { machine: publicMachineView(record) })
        return
      }

      if (method === 'POST' && path === '/api/machines/heartbeat') {
        const body = await readJsonBody(req)
        if (!body) {
          sendJson(res, 400, { error: 'invalid JSON body' })
          return
        }
        const installId = typeof body.installId === 'string' ? body.installId.trim() : ''
        const ts = typeof body.ts === 'number' ? body.ts : 0
        const signature = typeof body.signature === 'string' ? body.signature.trim() : ''
        const rawRoutes = Array.isArray(body.routes) ? body.routes : []
        if (!installId || !signature || Math.abs(now() - ts) > SIGNATURE_SKEW_MS) {
          sendJson(res, 400, { error: 'invalid heartbeat payload or stale timestamp' })
          return
        }
        const routes: BrokerRouteRecord[] = []
        for (const item of rawRoutes) {
          if (
            !item ||
            typeof item !== 'object' ||
            (item as { kind?: unknown }).kind !== 'tailscale-https' ||
            typeof (item as { url?: unknown }).url !== 'string' ||
            !isAllowedTailscaleHttpsRoute((item as { url: string }).url)
          ) {
            sendJson(res, 400, { error: 'v1 routes must be Tailscale HTTPS (*.ts.net) URLs' })
            return
          }
          routes.push({ kind: 'tailscale-https', url: (item as { url: string }).url })
        }
        const machine = await store.getMachine(installId)
        if (!machine) {
          sendJson(res, 404, { error: 'machine not enrolled' })
          return
        }
        const routeList = routes.map((r) => `${r.kind}:${r.url}`).join(',')
        const payload = `sb-machine-heartbeat-v1\n${installId}\n${ts}\n${routeList}`
        if (!verifyMachineSignature(machine.publicKeySpki, payload, signature)) {
          sendJson(res, 401, { error: 'invalid machine signature' })
          return
        }
        const label =
          typeof body.label === 'string' && body.label.trim() ? body.label.trim().slice(0, 100) : machine.label
        const kind = body.kind === 'server' ? 'server' : body.kind === 'desktop' ? 'desktop' : machine.kind
        const alwaysOn = typeof body.alwaysOn === 'boolean' ? body.alwaysOn : machine.alwaysOn
        await store.putMachine({
          ...machine,
          label,
          kind,
          alwaysOn,
          routes,
          lastSeenAt: now(),
        })
        sendJson(res, 200, { ok: true })
        return
      }

      if (method === 'GET' && path === '/api/machines') {
        const session = await authenticateRequest(req)
        if (!session) {
          sendJson(res, 401, { error: 'not authenticated' })
          return
        }
        const machines = await store.listMachinesByOwner(session.sub)
        sendJson(res, 200, { machines: machines.map(publicMachineView) })
        return
      }

      if (method === 'DELETE' && path.startsWith('/api/machines/')) {
        if (!hasCsrfHeader(req)) {
          sendJson(res, 403, { error: 'missing CSRF header' })
          return
        }
        const session = await authenticateRequest(req)
        if (!session) {
          sendJson(res, 401, { error: 'not authenticated' })
          return
        }
        const installId = decodeURIComponent(path.slice('/api/machines/'.length))
        const machine = await store.getMachine(installId)
        if (!machine || machine.ownerSub !== session.sub) {
          sendJson(res, 404, { error: 'machine not found' })
          return
        }
        await store.deleteMachine(installId)
        sendJson(res, 200, { ok: true })
        return
      }

      if (method === 'POST' && path === '/api/tickets') {
        if (!hasCsrfHeader(req)) {
          sendJson(res, 403, { error: 'missing CSRF header' })
          return
        }
        const session = await authenticateRequest(req)
        if (!session) {
          sendJson(res, 401, { error: 'not authenticated' })
          return
        }
        const body = await readJsonBody(req)
        const machineId = typeof body?.machineId === 'string' ? body.machineId.trim() : ''
        const browserJwk = parseEcPublicJwk(body?.browserPublicKeyJwk)
        if (!machineId || !browserJwk) {
          sendJson(res, 400, { error: 'machineId and valid P-256 browserPublicKeyJwk are required' })
          return
        }
        const machine = await store.getMachine(machineId)
        if (!machine || machine.ownerSub !== session.sub) {
          sendJson(res, 404, { error: 'machine not found' })
          return
        }
        const nowSec = Math.floor(now() / 1000)
        const expSec = nowSec + TICKET_TTL_SEC
        const browserKeyId = computeJwkThumbprint(browserJwk)
        const ticket = signEs256Jwt(
          {
            sub: session.sub,
            machineId: machine.installId,
            browserKeyId,
            jti: randomUUID(),
            iat: nowSec,
            exp: expSec,
            scopes: ['chat'],
          },
          signingPrivateKey,
          config.signingKeyId,
        )
        sendJson(res, 200, {
          ticket,
          machineId: machine.installId,
          browserKeyId,
          expiresAt: expSec * 1000,
        })
        return
      }

      sendJson(res, 404, { error: 'not found' })
    } catch (err) {
      if (err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE') {
        sendJson(res, 413, { error: 'request payload too large' })
        return
      }
      sendJson(res, 500, { error: 'internal server error' })
    }
  })
}
