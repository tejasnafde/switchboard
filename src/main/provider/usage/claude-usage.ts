/**
 * Claude subscription usage, read from `GET /api/oauth/usage`.
 *
 * Deliberately never refreshes the OAuth token itself: the CLI rotates it and
 * writes it back, and clears a dead refresh token, so refreshing here would
 * race the CLI and can log the user out. An expired token with a refresh token
 * is still a signed-in account (see provider-auth-state.ts), so the CLI is
 * asked to refresh it (claude-cli-refresh.ts) and the credential is read again.
 */

import { loginShellFor, oauthLoginCommand } from '@shared/provider-auth-format'
import { parseClaudeUsage } from '@shared/claude-usage-parse'
import type { ProviderUsage } from '@shared/provider-usage'
import { providerAuthState } from '@shared/provider-auth-state'
import { createMainLogger } from '../../logger'
import { readClaudeCredential } from './claude-keychain'
import { refreshClaudeTokenWithoutTurn, refreshClaudeTokenWithTurn } from './claude-cli-refresh'
import { redactSecrets } from './redact'

const log = createMainLogger('provider:usage-claude')

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'
const REQUEST_TIMEOUT_MS = 8000
/** The endpoint is gated on this scope; without it the API reports no limits. */
const REQUIRED_SCOPE = 'user:profile'
const RETRY_DELAY_MS = 400
/** Socket-level codes worth one more attempt. */
const TRANSIENT_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
])

/**
 * Env vars that mean plan limits do not apply. Checked against the resolved
 * spawn env rather than the instance's `auth_mode` column, which is UI-only
 * state the main process never reads: an 'env' instance with no key is still
 * OAuth, and an 'oauth_dir' instance can retain an injected API key.
 */
const NON_SUBSCRIPTION_ENV: Array<[string, string]> = [
  ['ANTHROPIC_API_KEY', 'this instance authenticates with an API key'],
  ['ANTHROPIC_AUTH_TOKEN', 'this instance authenticates with a bearer token'],
  ['ANTHROPIC_BASE_URL', 'this instance points at a custom API base URL'],
  ['CLAUDE_CODE_USE_BEDROCK', 'this instance runs through Amazon Bedrock'],
  ['CLAUDE_CODE_USE_VERTEX', 'this instance runs through Google Vertex AI'],
]

/**
 * undici reports every transport failure as the bare string "fetch failed"
 * and puts the actual reason on `.cause`, so surfacing only `err.message`
 * leaves the user (and the log) with nothing to act on. Happy-eyeballs
 * failures arrive as an AggregateError whose `.errors` hold the per-address
 * codes, which is the case that matters for a DNS or IPv6 problem.
 */
function describeFetchError(err: unknown): string {
  if (!(err instanceof Error)) return String(err)
  const parts: string[] = [err.message]
  const cause = (err as Error & { cause?: unknown }).cause
  if (cause instanceof Error) {
    const code = (cause as NodeJS.ErrnoException).code
    parts.push(code ? `${code}: ${cause.message}` : cause.message)
    const inner = (cause as { errors?: unknown }).errors
    if (Array.isArray(inner)) {
      const codes = inner
        .map((e) => (e instanceof Error ? ((e as NodeJS.ErrnoException).code ?? e.message) : String(e)))
        .filter(Boolean)
      if (codes.length > 0) parts.push(`[${[...new Set(codes)].join(', ')}]`)
    }
  } else if (typeof cause === 'string') {
    parts.push(cause)
  }
  return parts.join(' - ')
}

const DNS_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN'])

function causeCode(err: unknown): string | undefined {
  if (!(err instanceof Error)) return undefined
  const cause = (err as Error & { cause?: unknown }).cause
  if (!(cause instanceof Error)) return undefined
  const direct = (cause as NodeJS.ErrnoException).code
  if (direct) return direct
  const inner = (cause as { errors?: unknown }).errors
  if (Array.isArray(inner)) {
    for (const e of inner) {
      const c = e instanceof Error ? (e as NodeJS.ErrnoException).code : undefined
      if (c) return c
    }
  }
  return undefined
}

/**
 * A resolution failure here is usually macOS having negative-cached an empty
 * answer (mDNSResponder holds it for the zone's SOA TTL, ~30 min), which no
 * retry can outwait. The flush is the actual fix, so name it.
 */
function dnsHint(err: unknown): string {
  if (!DNS_CODES.has(causeCode(err) ?? '')) return ''
  return (
    ' DNS lookup failed - macOS may have cached an empty answer. Try:' +
    ' sudo dscacheutil -flushcache && sudo killall -HUP mDNSResponder'
  )
}

/** True for failures that a second attempt can plausibly fix. */
function isTransient(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  // A timeout was already given the full budget; retrying just doubles the wait.
  if (err.name === 'TimeoutError') return false
  const cause = (err as Error & { cause?: unknown }).cause
  const code = cause instanceof Error ? (cause as NodeJS.ErrnoException).code : undefined
  return err.message === 'fetch failed' || TRANSIENT_CODES.has(code ?? '')
}

/**
 * One retry, because undici keeps a process-lifetime connection pool: after
 * the machine sleeps, the first request through a stale keep-alive socket
 * fails even though the network is fine. Switchboard's main process runs for
 * days, so this is the common case rather than an edge one.
 */
async function requestUsage(accessToken: string): Promise<Response> {
  let lastErr: unknown
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await fetch(USAGE_URL, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          'anthropic-beta': 'oauth-2025-04-20',
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch (err) {
      lastErr = err
      if (attempt === 1 || !isTransient(err)) break
      log.debug(`usage request failed (${describeFetchError(err)}), retrying once`)
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS))
    }
  }
  throw lastErr
}

function base(instanceId: string, fetchedAtMs: number): ProviderUsage {
  return {
    instanceId,
    agentType: 'claude-code',
    status: 'error',
    plan: null,
    account: null,
    windows: [],
    overage: [],
    fetchedAtMs,
  }
}

export async function fetchClaudeUsage(
  instanceId: string,
  env: Record<string, string>,
  oauthDir: string | null,
  opts: { force?: boolean; refreshWithTurn?: boolean; background?: boolean } = {},
): Promise<ProviderUsage> {
  const now = Date.now()
  const result = base(instanceId, now)

  for (const [key, reason] of NON_SUBSCRIPTION_ENV) {
    if (env[key]) {
      return { ...result, status: 'not-applicable', message: `Plan limits do not apply - ${reason}.` }
    }
  }

  const configDir = env.CLAUDE_CONFIG_DIR ?? null
  const loginCommand = oauthLoginCommand('claude-code', oauthDir || configDir || '~/.claude', loginShellFor())

  // Only the user's Usage refresh reads past what the keychain cache kept.
  let credential = await readClaudeCredential(configDir, {
    fresh: opts.force || opts.refreshWithTurn,
    owner: instanceId,
  })
  if (credential.kind === 'found' && credential.credential.hasRefreshToken) {
    // The turn is the user's explicit "Refresh now", so it also covers a 401
    // on a token that had not expired locally. The no-model path only helps
    // when the CLI itself considers the token expired.
    const expired = providerAuthState({ credential: credential.credential, nowMs: now }) === 'refresh-pending'
    // A background read never spawns the CLI and never reads the keychain
    // again: a stale token simply reads as refresh-pending.
    if (opts.refreshWithTurn || (expired && !opts.background)) {
      await (opts.refreshWithTurn ? refreshClaudeTokenWithTurn(env) : refreshClaudeTokenWithoutTurn(env))
      credential = await readClaudeCredential(configDir, { fresh: true, owner: instanceId })
    }
  }
  if (credential.kind === 'unsupported') {
    return { ...result, status: 'unsupported', message: credential.message }
  }
  if (credential.kind === 'error') {
    return { ...result, status: 'error', message: credential.message }
  }
  if (credential.kind === 'missing') {
    return {
      ...result,
      status: 'unauthenticated',
      message: credential.message,
      ...(loginCommand ? { command: loginCommand } : {}),
    }
  }

  const { accessToken, subscriptionType, scopes } = credential.credential
  const plan = subscriptionType
  const refreshPending: ProviderUsage = {
    ...result,
    status: 'refresh-pending',
    plan,
    message:
      "Signed in. The token refreshes on this account's next chat, and usage appears after it." +
      ' Refresh now sends one tiny message on the smallest model, which uses a small amount of quota.',
  }

  const state = providerAuthState({ credential: credential.credential, nowMs: Date.now() })
  if (state === 'refresh-pending' && !opts.refreshWithTurn) return refreshPending
  if (state === 'refresh-pending') {
    // A real turn went through the CLI and the token is still stale, so its
    // refresh failed: the refresh token is dead, or the turn never ran.
    return {
      ...result,
      status: 'unauthenticated',
      plan,
      message: 'A refresh turn did not renew this login. If chats on this account fail too, log in again.',
      ...(loginCommand ? { command: loginCommand } : {}),
    }
  }
  if (state === 'logged-out') {
    return {
      ...result,
      status: 'unauthenticated',
      plan,
      message: 'The stored login expired and has no refresh token, so it cannot be renewed. Log in again.',
      ...(loginCommand ? { command: loginCommand } : {}),
    }
  }

  if (scopes.length > 0 && !scopes.includes(REQUIRED_SCOPE)) {
    return {
      ...result,
      status: 'not-applicable',
      plan,
      message: `This login is missing the ${REQUIRED_SCOPE} scope, which plan usage reporting requires.`,
      ...(loginCommand ? { command: loginCommand } : {}),
    }
  }

  let response: Response
  try {
    response = await requestUsage(accessToken)
  } catch (err) {
    // Redacted: this message is not ours, and it is rendered in the UI.
    const message = redactSecrets(describeFetchError(err))
    log.warn(`usage request failed: ${message}`)
    return {
      ...result,
      status: 'error',
      plan,
      message: `Could not reach the usage endpoint: ${message}${dnsHint(err)}`,
    }
  }

  if (response.status === 401 || response.status === 403) {
    // The server can reject a token before its stored expiry. With a refresh
    // token the CLI recovers from a 401 on its next call, so this is not a
    // logout unless a refresh turn just ran and it is still rejected. A 403
    // is a scope problem that no refresh fixes.
    if (response.status === 401 && credential.credential.hasRefreshToken && !opts.refreshWithTurn) return refreshPending
    return {
      ...result,
      status: 'unauthenticated',
      plan,
      message:
        'The stored login was rejected. It may have been revoked, or it may lack the scope needed for usage reporting.',
      ...(loginCommand ? { command: loginCommand } : {}),
    }
  }
  if (!response.ok) {
    log.warn(`usage endpoint returned ${response.status}`)
    return { ...result, status: 'error', plan, message: `Usage endpoint returned HTTP ${response.status}.` }
  }

  let body: unknown
  try {
    body = await response.json()
  } catch {
    return { ...result, status: 'error', plan, message: 'Usage endpoint returned a body that was not JSON.' }
  }

  const parsed = parseClaudeUsage(body)
  if (!parsed.ok) {
    return { ...result, status: 'error', plan, message: parsed.error ?? 'Usage response could not be parsed.' }
  }
  if (parsed.windows.length === 0 && parsed.overage.length === 0) {
    return { ...result, status: 'not-applicable', plan, message: 'No plan limits are reported for this account.' }
  }

  return {
    ...result,
    status: 'ok',
    plan,
    windows: parsed.windows,
    overage: parsed.overage,
  }
}
