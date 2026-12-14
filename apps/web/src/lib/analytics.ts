/**
 * Anonymous usage counts for Switchboard Web, default on, one click to turn off.
 *
 * What leaves the browser: the event name, a random browser id and the closed
 * list properties `buildAnalyticsEnvelope` allows for the web surface
 * (`app_launched`, `web_signed_in`, `pairing`, `machine_linked`). Never a
 * prompt, path, name, email, host name or link code.
 *
 * localStorage keys (read on every event, so the toggle takes effect at once):
 *   sb.analytics.enabled     'false' means off; unset means on
 *   sb.analytics.installId   UUID minted at the first send
 *   sb.analytics.noticeSeen  'true' once the first-visit notice was dismissed
 *
 * Nothing is sent, and no id is minted, until the notice was dismissed with
 * analytics left on. Events before that are dropped, not queued.
 */
import {
  ANALYTICS_ENDPOINT,
  buildAnalyticsEnvelope,
  type AnalyticsEnvironment,
  type AnalyticsEventName,
  type PairingOutcome,
} from '@shared/analytics-envelope'

export const ANALYTICS_ENABLED_KEY = 'sb.analytics.enabled'
export const ANALYTICS_INSTALL_ID_KEY = 'sb.analytics.installId'
export const ANALYTICS_NOTICE_SEEN_KEY = 'sb.analytics.noticeSeen'
/** sessionStorage: set when this tab leaves for Google sign-in, read on return. */
export const ANALYTICS_SIGN_IN_KEY = 'sb.analytics.signInStarted'

const POST_TIMEOUT_MS = 3_000

export interface AnalyticsStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** Posts one JSON envelope; must never throw. */
export type AnalyticsTransport = (body: string) => Promise<void>

export interface WebAnalyticsDeps {
  storage: AnalyticsStorage
  sessionStorage: AnalyticsStorage
  transport: AnalyticsTransport
  environment: AnalyticsEnvironment
  randomId: () => string
}

export interface WebAnalytics {
  isEnabled(): boolean
  setEnabled(enabled: boolean): void
  shouldShowNotice(): boolean
  /** Either notice button: marks it seen; "Turn off" also turns analytics off. */
  dismissNotice(turnOff: boolean): void
  track(event: AnalyticsEventName, properties?: Record<string, unknown>): void
  /** `app_launched` once per page load, the first time the notice gate is open. */
  trackLaunchOnce(): void
  markSignInStarted(): void
  /** The broker reports a session: counts `web_signed_in` only after this tab started a sign-in. */
  noteAuthenticated(): void
  pairingPending(machineId: string): void
  pairingEnded(machineId: string, outcome: PairingOutcome): void
  /** Drops a pending approval without a report (unlink, sign out). */
  pairingForget(machineId: string): void
}

export async function postAnalyticsEnvelope(body: string): Promise<void> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), POST_TIMEOUT_MS)
  try {
    const res = await fetch(ANALYTICS_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      credentials: 'omit',
      keepalive: true,
      signal: controller.signal,
    })
    if (!res.ok) console.debug('[SB:analytics] post refused', res.status)
  } catch (err) {
    console.debug('[SB:analytics] post failed', err instanceof Error ? err.message : String(err))
  } finally {
    clearTimeout(timer)
  }
}

export function createWebAnalytics(deps: WebAnalyticsDeps): WebAnalytics {
  let launched = false
  const pendingPairings = new Set<string>()

  const isEnabled = () => deps.storage.getItem(ANALYTICS_ENABLED_KEY) !== 'false'
  const noticeSeen = () => deps.storage.getItem(ANALYTICS_NOTICE_SEEN_KEY) === 'true'

  function installId(): string {
    const existing = deps.storage.getItem(ANALYTICS_INSTALL_ID_KEY)
    if (existing) return existing
    const minted = deps.randomId()
    deps.storage.setItem(ANALYTICS_INSTALL_ID_KEY, minted)
    return minted
  }

  function track(event: AnalyticsEventName, properties: Record<string, unknown> = {}): void {
    if (!noticeSeen() || !isEnabled() || deps.environment !== 'production') return
    const envelope = buildAnalyticsEnvelope(
      { enabled: true, environment: deps.environment, surface: 'web', platform: 'web', installId: installId() },
      event,
      properties,
    )
    if (!envelope) return
    void deps.transport(JSON.stringify(envelope))
  }

  return {
    isEnabled,
    setEnabled(enabled) {
      deps.storage.setItem(ANALYTICS_ENABLED_KEY, enabled ? 'true' : 'false')
    },
    shouldShowNotice: () => !noticeSeen(),
    dismissNotice(turnOff) {
      if (turnOff) deps.storage.setItem(ANALYTICS_ENABLED_KEY, 'false')
      deps.storage.setItem(ANALYTICS_NOTICE_SEEN_KEY, 'true')
    },
    track,
    trackLaunchOnce() {
      if (launched || !noticeSeen()) return
      launched = true
      track('app_launched')
    },
    markSignInStarted() {
      deps.sessionStorage.setItem(ANALYTICS_SIGN_IN_KEY, '1')
    },
    noteAuthenticated() {
      if (deps.sessionStorage.getItem(ANALYTICS_SIGN_IN_KEY) === null) return
      deps.sessionStorage.removeItem(ANALYTICS_SIGN_IN_KEY)
      track('web_signed_in')
    },
    pairingPending(machineId) {
      pendingPairings.add(machineId)
    },
    pairingEnded(machineId, outcome) {
      if (!pendingPairings.delete(machineId)) return
      track('pairing', { kind: 'web', outcome })
    },
    pairingForget(machineId) {
      pendingPairings.delete(machineId)
    },
  }
}

/** How a socket this page waited on for approval ended; null while the machine still asks for approval. */
export function webPairingOutcome(
  state: string,
  ws: { approvalRequired: boolean; browserRevoked: boolean },
): PairingOutcome | null {
  if (state === 'connected' || ws.approvalRequired) return null
  if (ws.browserRevoked) return 'rejected'
  return state === 'reconnecting' ? 'unreachable' : 'failed'
}

/** Wraps a Web Storage area; private browsing may block it, which reads as empty. */
function safeStorage(pick: () => Storage): AnalyticsStorage {
  return {
    getItem(key) {
      try {
        return pick().getItem(key)
      } catch (err) {
        console.debug('[SB:analytics] storage read failed', err instanceof Error ? err.message : String(err))
        return null
      }
    },
    setItem(key, value) {
      try {
        pick().setItem(key, value)
      } catch (err) {
        console.debug('[SB:analytics] storage write failed', err instanceof Error ? err.message : String(err))
      }
    },
    removeItem(key) {
      try {
        pick().removeItem(key)
      } catch (err) {
        console.debug('[SB:analytics] storage remove failed', err instanceof Error ? err.message : String(err))
      }
    },
  }
}

const isProd = (import.meta as ImportMeta & { env?: { PROD?: boolean } }).env?.PROD === true

export const webAnalytics: WebAnalytics = createWebAnalytics({
  storage: safeStorage(() => localStorage),
  sessionStorage: safeStorage(() => sessionStorage),
  transport: postAnalyticsEnvelope,
  environment: isProd ? 'production' : 'development',
  randomId: () => crypto.randomUUID(),
})
