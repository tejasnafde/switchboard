import { ANALYTICS_ENDPOINT } from '@shared/analytics-envelope'
import {
  ANALYTICS_ENABLED_KEY,
  ANALYTICS_INSTALL_ID_KEY,
  createAnalytics,
  surfaceForOs,
  type AnalyticsDeps,
} from '../analytics'

const ID = '0b6f3a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b'

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial))
  return {
    map,
    getItem: jest.fn(async (k: string) => map.get(k) ?? null),
    setItem: jest.fn(async (k: string, v: string) => void map.set(k, v)),
  }
}

function setup(overrides: Partial<AnalyticsDeps> = {}, initial: Record<string, string> = {}) {
  const storage = memoryStorage(initial)
  const transport = jest.fn(async (_url: string, _body: string, _signal: AbortSignal) => undefined)
  const newId = jest.fn(() => ID.toUpperCase())
  const deps: AnalyticsDeps = { storage, transport, newId, os: 'ios', dev: false, ...overrides }
  return { analytics: createAnalytics(deps), storage, transport, newId }
}

describe('surfaceForOs', () => {
  it('maps iOS and Android to their surface and platform', () => {
    expect(surfaceForOs('ios')).toEqual({ surface: 'ios', platform: 'ios' })
    expect(surfaceForOs('android')).toEqual({ surface: 'android', platform: 'android_expo' })
    expect(surfaceForOs('web')).toBeNull()
  })
})

describe('createAnalytics', () => {
  it('mints a lowercase install id on the first send, stores it, and posts the envelope', async () => {
    const { analytics, storage, transport } = setup()
    await analytics.track('app_launched', { app_version: '0.4.3' })
    expect(storage.map.get(ANALYTICS_INSTALL_ID_KEY)).toBe(ID)
    expect(transport).toHaveBeenCalledTimes(1)
    const [url, body] = transport.mock.calls[0]
    expect(url).toBe(ANALYTICS_ENDPOINT)
    expect(JSON.parse(body)).toMatchObject({
      event: 'app_launched',
      surface: 'ios',
      platform: 'ios',
      install_id: ID,
      properties: { app_version: '0.4.3' },
    })
  })

  it('reuses the stored install id', async () => {
    const stored = '11111111-2222-4333-8444-555555555555'
    const { analytics, transport, newId } = setup({}, { [ANALYTICS_INSTALL_ID_KEY]: stored })
    await analytics.track('pairing', { kind: 'phone', outcome: 'paired' })
    expect(newId).not.toHaveBeenCalled()
    expect(JSON.parse(transport.mock.calls[0][1]).install_id).toBe(stored)
  })

  it('mints one id when two events race on the first run', async () => {
    const { analytics, newId, transport } = setup()
    await Promise.all([
      analytics.track('app_launched', { app_version: '0.4.3' }),
      analytics.track('pairing', { kind: 'phone', outcome: 'paired' }),
    ])
    expect(newId).toHaveBeenCalledTimes(1)
    expect(transport).toHaveBeenCalledTimes(2)
  })

  it('reads the preference on every call and sends nothing when it is off', async () => {
    const { analytics, storage, transport, newId } = setup()
    storage.map.set(ANALYTICS_ENABLED_KEY, 'false')
    await analytics.track('app_launched', { app_version: '0.4.3' })
    expect(transport).not.toHaveBeenCalled()
    expect(newId).not.toHaveBeenCalled()
    storage.map.set(ANALYTICS_ENABLED_KEY, 'true')
    await analytics.track('app_launched', { app_version: '0.4.3' })
    expect(transport).toHaveBeenCalledTimes(1)
  })

  it('sends nothing from a development build', async () => {
    const { analytics, transport } = setup({ dev: true })
    await analytics.track('app_launched', { app_version: '0.4.3' })
    expect(transport).not.toHaveBeenCalled()
  })

  it('sends nothing for an event the phone may not report', async () => {
    const { analytics, transport } = setup({ os: 'android' })
    await analytics.track('session_started', { provider: 'claude' })
    expect(transport).not.toHaveBeenCalled()
  })

  it('never throws when the transport fails', async () => {
    const { analytics } = setup({
      transport: jest.fn(async () => {
        throw new Error('offline')
      }),
    })
    await expect(analytics.track('app_launched', { app_version: '0.4.3' })).resolves.toBeUndefined()
  })

  it('never throws when storage fails', async () => {
    const { analytics, transport } = setup({
      storage: {
        getItem: jest.fn(async () => {
          throw new Error('disk')
        }),
        setItem: jest.fn(async () => undefined),
      },
    })
    await expect(analytics.track('app_launched', { app_version: '0.4.3' })).resolves.toBeUndefined()
    expect(transport).not.toHaveBeenCalled()
  })

  it('aborts a request that takes longer than the timeout', async () => {
    jest.useFakeTimers()
    try {
      let aborted = false
      const transport = jest.fn(
        (_url: string, _body: string, signal: AbortSignal) =>
          new Promise<void>((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              aborted = true
              reject(new Error('aborted'))
            })
          }),
      )
      const { analytics } = setup({ transport, timeoutMs: 3000 })
      const done = analytics.track('app_launched', { app_version: '0.4.3' })
      // Let the storage reads settle before the transport is called.
      for (let i = 0; i < 10 && transport.mock.calls.length === 0; i++) await Promise.resolve()
      expect(transport).toHaveBeenCalled()
      jest.advanceTimersByTime(3000)
      await done
      expect(aborted).toBe(true)
    } finally {
      jest.useRealTimers()
    }
  })
})
