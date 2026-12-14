/**
 * Anonymous usage counts from the phone: `app_launched` and `pairing` only.
 * The shared builder decides what may leave the device; this module adds the
 * preference, the install id and a fire-and-forget POST. It never throws.
 */
import AsyncStorage from '@react-native-async-storage/async-storage'
import * as Application from 'expo-application'
import * as Crypto from 'expo-crypto'
import { Platform } from 'react-native'
import { createLogger } from '@shared/logger'
import {
  ANALYTICS_ENDPOINT,
  buildAnalyticsEnvelope,
  type AnalyticsEventName,
  type AnalyticsPlatform,
  type AnalyticsSurface,
  type PairingOutcome,
} from '@shared/analytics-envelope'

/** 'false' turns the counts off; absent or anything else is the default, on. */
export const ANALYTICS_ENABLED_KEY = 'sb-analytics-enabled'
export const ANALYTICS_INSTALL_ID_KEY = 'sb-analytics-install-id'

const TIMEOUT_MS = 3000
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const log = createLogger('lib:analytics')

export type AnalyticsTransport = (url: string, body: string, signal: AbortSignal) => Promise<unknown>

export interface AnalyticsDeps {
  storage: { getItem(key: string): Promise<string | null>; setItem(key: string, value: string): Promise<void> }
  transport: AnalyticsTransport
  newId: () => string
  os: string
  dev: boolean
  timeoutMs?: number
}

export function surfaceForOs(os: string): { surface: AnalyticsSurface; platform: AnalyticsPlatform } | null {
  if (os === 'ios') return { surface: 'ios', platform: 'ios' }
  if (os === 'android') return { surface: 'android', platform: 'android_expo' }
  return null
}

export function createAnalytics(deps: AnalyticsDeps) {
  let installId: Promise<string | null> | null = null

  async function readInstallId(): Promise<string | null> {
    const stored = await deps.storage.getItem(ANALYTICS_INSTALL_ID_KEY)
    if (stored && UUID_V4.test(stored)) return stored
    const minted = deps.newId().toLowerCase()
    if (!UUID_V4.test(minted)) {
      log.debug('minted install id is not a UUID v4, not sending')
      return null
    }
    await deps.storage.setItem(ANALYTICS_INSTALL_ID_KEY, minted)
    return minted
  }

  /** One read or mint per run, shared by events that race on the first launch. */
  function getInstallId(): Promise<string | null> {
    installId ??= readInstallId().catch((err) => {
      installId = null
      throw err
    })
    return installId
  }

  async function track(event: AnalyticsEventName, properties: Record<string, unknown> = {}): Promise<void> {
    try {
      if ((await deps.storage.getItem(ANALYTICS_ENABLED_KEY)) === 'false') return
      const target = surfaceForOs(deps.os)
      if (!target || deps.dev) return
      const id = await getInstallId()
      if (!id) return
      const envelope = buildAnalyticsEnvelope(
        { enabled: true, environment: 'production', ...target, installId: id },
        event,
        properties,
      )
      if (!envelope) return
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? TIMEOUT_MS)
      try {
        await deps.transport(ANALYTICS_ENDPOINT, JSON.stringify(envelope), controller.signal)
      } finally {
        clearTimeout(timer)
      }
    } catch (err) {
      log.debug('usage count not sent', event, err)
    }
  }

  return { track }
}

const fetchTransport: AnalyticsTransport = async (url, body, signal) => {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal })
  if (!res.ok) throw new Error(`analytics endpoint answered ${res.status}`)
}

const analytics = createAnalytics({
  storage: AsyncStorage,
  transport: fetchTransport,
  newId: () => Crypto.randomUUID(),
  os: Platform.OS,
  dev: __DEV__,
})

/** Fire and forget. */
export function trackAppLaunched(): void {
  void analytics.track('app_launched', { app_version: Application.nativeApplicationVersion ?? undefined })
}

/** Fire and forget. */
export function trackPairing(outcome: PairingOutcome): void {
  void analytics.track('pairing', { kind: 'phone', outcome })
}

/** Settings > Share anonymous usage counts. Reads as off when storage fails, so nothing is sent by mistake. */
export async function readShareUsageCounts(): Promise<boolean> {
  try {
    return (await AsyncStorage.getItem(ANALYTICS_ENABLED_KEY)) !== 'false'
  } catch (err) {
    log.warn('reading the usage counts preference failed', err)
    return false
  }
}

export async function writeShareUsageCounts(on: boolean): Promise<void> {
  try {
    await AsyncStorage.setItem(ANALYTICS_ENABLED_KEY, on ? 'true' : 'false')
  } catch (err) {
    log.warn('saving the usage counts preference failed', err)
  }
}
