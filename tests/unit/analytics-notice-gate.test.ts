/** Desktop analytics send nothing, and mint no install id, until the first-launch notice is dismissed with analytics on. */
import { createMigratedDb } from './helpers/test-db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getSetting, setSetting } from '../../src/main/db/database'
import {
  ANALYTICS_ENABLED_SETTING,
  ANALYTICS_INSTALL_ID_SETTING,
  ANALYTICS_NOTICE_SEEN_SETTING,
  configureAnalytics,
  trackAnalyticsEvent,
  trackAppLaunched,
} from '../../src/main/analytics'

const fetchMock = vi.fn(async () => new Response(null, { status: 204 }))

beforeEach(() => {
  createMigratedDb()
  fetchMock.mockClear()
  vi.stubGlobal('fetch', fetchMock)
  configureAnalytics({ environment: 'production', appVersion: '1.2.3', arch: 'arm64', translated: false })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('analytics notice gate', () => {
  it('sends nothing and mints no install id before the notice is dismissed', () => {
    trackAppLaunched()
    trackAnalyticsEvent('tour_completed')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(getSetting(ANALYTICS_INSTALL_ID_SETTING)).toBeNull()
  })

  it('sends nothing when the user turned analytics off at the notice', () => {
    setSetting(ANALYTICS_ENABLED_SETTING, 'false')
    setSetting(ANALYTICS_NOTICE_SEEN_SETTING, 'true')
    trackAppLaunched()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(getSetting(ANALYTICS_INSTALL_ID_SETTING)).toBeNull()
  })

  it('sends once the notice was dismissed with analytics left on', () => {
    // Analytics have no Linux platform, so pin one that sends.
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    setSetting(ANALYTICS_NOTICE_SEEN_SETTING, 'true')
    try {
      trackAppLaunched()
    } finally {
      Object.defineProperty(process, 'platform', platform)
    }
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    const body = JSON.parse(String(init.body))
    expect(body.event).toBe('app_launched')
    expect(body.install_id).toBe(getSetting(ANALYTICS_INSTALL_ID_SETTING))
  })
})
