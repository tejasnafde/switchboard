/**
 * Runtime configuration loader for the Switchboard Cloud Run broker.
 *
 * Every secret is injected at runtime from Google Secret Manager via Cloud Run
 * `--set-secrets` (either as a single JSON secret `SWITCHBOARD_BROKER_CONFIG`
 * or individual secret env vars). Nothing is hardcoded.
 */

export interface BrokerConfig {
  /** Public origin of the web app and broker (default: https://web.switchboard.tn07.dev). */
  publicOrigin: string
  /** Google OAuth 2.0 web client ID (tn07 consent screen in teejayproject). */
  oauthClientId: string
  /** Google OAuth 2.0 web client secret (from Secret Manager). */
  oauthClientSecret: string
  /** Verified Google subject IDs (`sub`) allowed to sign in. Owner-only at launch. */
  ownerSubs: string[]
  /** HMAC secret used to sign the HttpOnly browser session cookie. */
  sessionSecret: string
  /** PKCS#8 PEM ECDSA P-256 private key used to sign 60-second ES256 machine tickets. */
  signingKeyPem: string
  /** Key ID published in /api/jwks.json and ticket headers. */
  signingKeyId: string
  /** Shared secret sent by the Cloudflare edge Worker in `X-SB-Edge` before trusting `CF-Connecting-IP`. */
  edgeSecret?: string
  /** Maximum requests per minute per client IP bucket. */
  rateLimitMaxPerMinute?: number
  /** Maximum distinct IP buckets tracked before evicting expired/oldest entries. */
  maxRateLimitBuckets?: number
}

interface BrokerConfigJson {
  OAUTH_CLIENT_ID?: string
  OAUTH_CLIENT_SECRET?: string
  OWNER_SUBS?: string | string[]
  SESSION_SECRET?: string
  SIGNING_KEY_PEM?: string
  SIGNING_KEY_ID?: string
  EDGE_SECRET?: string
  PUBLIC_ORIGIN?: string
}

function parseOwnerSubs(raw: string | string[] | undefined): string[] {
  if (Array.isArray(raw)) return raw.map((s) => s.trim()).filter(Boolean)
  if (typeof raw === 'string')
    return raw
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean)
  return []
}

function required(name: string, value: string | undefined): string {
  if (!value || !value.trim()) {
    throw new Error(`Missing required broker configuration value: ${name}`)
  }
  return value.trim()
}

export function loadBrokerConfigFromEnv(env: NodeJS.ProcessEnv = process.env): BrokerConfig {
  let blob: BrokerConfigJson = {}
  if (env.SWITCHBOARD_BROKER_CONFIG) {
    blob = JSON.parse(env.SWITCHBOARD_BROKER_CONFIG) as BrokerConfigJson
  }

  const publicOrigin = (env.PUBLIC_ORIGIN ?? blob.PUBLIC_ORIGIN ?? 'https://web.switchboard.tn07.dev').replace(
    /\/$/,
    '',
  )
  const oauthClientId = required('OAUTH_CLIENT_ID', env.SWITCHBOARD_WEB_OAUTH_CLIENT_ID ?? blob.OAUTH_CLIENT_ID)
  const oauthClientSecret = required(
    'OAUTH_CLIENT_SECRET',
    env.SWITCHBOARD_WEB_OAUTH_CLIENT_SECRET ?? blob.OAUTH_CLIENT_SECRET,
  )
  const ownerSubs = parseOwnerSubs(env.SWITCHBOARD_OWNER_SUBS ?? blob.OWNER_SUBS)
  if (ownerSubs.length === 0) {
    throw new Error('Missing required broker configuration value: OWNER_SUBS')
  }
  const sessionSecret = required('SESSION_SECRET', env.SWITCHBOARD_SESSION_SECRET ?? blob.SESSION_SECRET)
  const signingKeyPem = required('SIGNING_KEY_PEM', env.SWITCHBOARD_BROKER_SIGNING_KEY_PEM ?? blob.SIGNING_KEY_PEM)
  const signingKeyId = (env.SWITCHBOARD_BROKER_SIGNING_KEY_ID ?? blob.SIGNING_KEY_ID ?? 'sb-broker-1').trim()
  const edgeSecret = (env.SWITCHBOARD_EDGE_SECRET ?? blob.EDGE_SECRET)?.trim() || undefined

  return {
    publicOrigin,
    oauthClientId,
    oauthClientSecret,
    ownerSubs,
    sessionSecret,
    signingKeyPem,
    signingKeyId,
    edgeSecret,
  }
}
