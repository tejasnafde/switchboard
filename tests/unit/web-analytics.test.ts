/**
 * Switchboard Web anonymous usage counts (`apps/web/src/lib/analytics.ts`):
 * the notice gate, the toggle, install id minting, sign-in detection, the
 * pairing outcome tracker and the fetch transport.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  ANALYTICS_ENABLED_KEY,
  ANALYTICS_INSTALL_ID_KEY,
  ANALYTICS_NOTICE_SEEN_KEY,
  createWebAnalytics,
  postAnalyticsEnvelope,
  type AnalyticsStorage,
  webPairingOutcome,
} from '../../apps/web/src/lib/analytics'
import { ANALYTICS_ENDPOINT } from '../../src/shared/analytics-envelope'

const UUID = '0b6f3c4e-1a2b-4c3d-8e9f-0123456789ab'

function memoryStorage(seed: Record<string, string> = {}): AnalyticsStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(seed))
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  }
}

function setup(opts: { seen?: boolean; enabled?: boolean; environment?: 'production' | 'development' } = {}) {
  const seed: Record<string, string> = {}
  if (opts.seen) seed[ANALYTICS_NOTICE_SEEN_KEY] = 'true'
  if (opts.enabled === false) seed[ANALYTICS_ENABLED_KEY] = 'false'
  const storage = memoryStorage(seed)
  const session = memoryStorage()
  const sent: Array<Record<string, unknown>> = []
  const randomId = vi.fn(() => UUID)
  const analytics = createWebAnalytics({
    storage,
    sessionStorage: session,
    environment: opts.environment ?? 'production',
    randomId,
    transport: async (body) => {
      sent.push(JSON.parse(body) as Record<string, unknown>)
    },
  })
  return { analytics, storage, session, sent, randomId }
}

describe('web analytics notice gate', () => {
  it('drops events and mints no id before the notice was dismissed', () => {
    const { analytics, storage, sent, randomId } = setup()
    expect(analytics.shouldShowNotice()).toBe(true)
    analytics.track('web_signed_in')
    analytics.trackLaunchOnce()
    expect(sent).toHaveLength(0)
    expect(randomId).not.toHaveBeenCalled()
    expect(storage.data.has(ANALYTICS_INSTALL_ID_KEY)).toBe(false)
  })

  it('OK marks the notice seen and sends app_launched once for this page', () => {
    const { analytics, storage, sent } = setup()
    analytics.dismissNotice(false)
    expect(analytics.shouldShowNotice()).toBe(false)
    expect(storage.data.get(ANALYTICS_NOTICE_SEEN_KEY)).toBe('true')
    analytics.trackLaunchOnce()
    expect(sent.map((e) => e.event)).toEqual(['app_launched'])
    expect(sent[0]).toMatchObject({ surface: 'web', platform: 'web', install_id: UUID, properties: {} })
    expect(storage.data.get(ANALYTICS_INSTALL_ID_KEY)).toBe(UUID)
  })

  it('Turn off marks the notice seen, turns analytics off and sends nothing', () => {
    const { analytics, storage, sent, randomId } = setup()
    analytics.dismissNotice(true)
    expect(analytics.shouldShowNotice()).toBe(false)
    expect(storage.data.get(ANALYTICS_ENABLED_KEY)).toBe('false')
    expect(analytics.isEnabled()).toBe(false)
    analytics.trackLaunchOnce()
    analytics.track('machine_linked', { kind: 'web' })
    expect(sent).toHaveLength(0)
    expect(randomId).not.toHaveBeenCalled()
  })

  it('sends app_launched at most once per page load', () => {
    const { analytics, sent } = setup({ seen: true })
    analytics.trackLaunchOnce()
    analytics.trackLaunchOnce()
    expect(sent.map((e) => e.event)).toEqual(['app_launched'])
  })

  it('reuses a stored install id', () => {
    const { analytics, storage, sent, randomId } = setup({ seen: true })
    storage.setItem(ANALYTICS_INSTALL_ID_KEY, '11111111-2222-4333-8444-555555555555')
    analytics.track('machine_linked', { kind: 'web' })
    expect(randomId).not.toHaveBeenCalled()
    expect(sent[0].install_id).toBe('11111111-2222-4333-8444-555555555555')
  })
})

describe('web analytics toggle and envelope', () => {
  it('unset means on; the toggle takes effect at once', () => {
    const { analytics, sent } = setup({ seen: true })
    expect(analytics.isEnabled()).toBe(true)
    analytics.setEnabled(false)
    analytics.track('machine_linked', { kind: 'web' })
    expect(sent).toHaveLength(0)
    analytics.setEnabled(true)
    analytics.track('machine_linked', { kind: 'web' })
    expect(sent).toHaveLength(1)
  })

  it('sends nothing from a development build', () => {
    const { analytics, sent } = setup({ seen: true, environment: 'development' })
    analytics.trackLaunchOnce()
    expect(sent).toHaveLength(0)
  })

  it('refuses events the web surface does not send and strips unknown properties', () => {
    const { analytics, sent } = setup({ seen: true })
    analytics.track('session_started', { provider: 'claude' })
    analytics.track('pairing', { kind: 'web', outcome: 'paired', host: 'secret-host' })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ event: 'pairing', properties: { kind: 'web', outcome: 'paired' } })
  })
})

describe('web sign-in detection', () => {
  it('counts a sign-in only after this tab started one', () => {
    const { analytics, sent } = setup({ seen: true })
    analytics.noteAuthenticated()
    expect(sent).toHaveLength(0)
    analytics.markSignInStarted()
    analytics.noteAuthenticated()
    analytics.noteAuthenticated()
    expect(sent.map((e) => e.event)).toEqual(['web_signed_in'])
  })

  it('consumes the marker even while analytics is off', () => {
    const { analytics, session, sent } = setup({ seen: true, enabled: false })
    analytics.markSignInStarted()
    analytics.noteAuthenticated()
    expect(session.data.size).toBe(0)
    expect(sent).toHaveLength(0)
  })
})

describe('web pairing tracker', () => {
  it('reports one outcome per approval that started on this page', () => {
    const { analytics, sent } = setup({ seen: true })
    analytics.pairingEnded('m1', 'paired')
    expect(sent).toHaveLength(0)
    analytics.pairingPending('m1')
    analytics.pairingPending('m1')
    analytics.pairingEnded('m1', 'paired')
    analytics.pairingEnded('m1', 'paired')
    analytics.pairingPending('m2')
    analytics.pairingEnded('m2', 'rejected')
    analytics.pairingPending('m3')
    analytics.pairingEnded('m3', 'unreachable')
    expect(sent.map((e) => (e.properties as Record<string, string>).outcome)).toEqual([
      'paired',
      'rejected',
      'unreachable',
    ])
    expect(sent.every((e) => (e.properties as Record<string, string>).kind === 'web')).toBe(true)
  })

  it('forgets a pending approval without a report', () => {
    const { analytics, sent } = setup({ seen: true })
    analytics.pairingPending('m1')
    analytics.pairingForget('m1')
    analytics.pairingEnded('m1', 'failed')
    expect(sent).toHaveLength(0)
  })
})

describe('postAnalyticsEnvelope', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('posts JSON without credentials, with keepalive and an abort signal', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)
    await postAnalyticsEnvelope('{"event":"app_launched"}')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe(ANALYTICS_ENDPOINT)
    expect(init).toMatchObject({
      method: 'POST',
      credentials: 'omit',
      keepalive: true,
      body: '{"event":"app_launched"}',
      headers: { 'Content-Type': 'application/json' },
    })
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it('never throws on a network failure or a bad status', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new Error('offline'))),
    )
    await expect(postAnalyticsEnvelope('{}')).resolves.toBeUndefined()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 500 })),
    )
    await expect(postAnalyticsEnvelope('{}')).resolves.toBeUndefined()
    expect(debug).toHaveBeenCalledTimes(2)
  })
})

describe('webPairingOutcome', () => {
  it('maps a socket that stopped waiting for approval to an outcome', () => {
    const at = (state: string, approvalRequired = false, browserRevoked = false) =>
      webPairingOutcome(state, { approvalRequired, browserRevoked })
    expect(at('connected')).toBeNull()
    expect(at('closed', true)).toBeNull()
    expect(at('closed', false, true)).toBe('rejected')
    expect(at('reconnecting')).toBe('unreachable')
    expect(at('closed')).toBe('failed')
  })
})
