/** A browser that got in another way must not leave an approval card that adds a second session. */
import { expect, it, vi } from 'vitest'

vi.mock('../../src/main/db/database', () => ({ getSetting: vi.fn(), setSetting: vi.fn() }))

import { createWebBrowserKeyStore } from '../../src/main/backend/web-browser-keys'

it('drops the waiting card once approval is turned off and the browser connects', () => {
  const settings = new Map<string, string>()
  const onPendingChanged = vi.fn()
  const store = createWebBrowserKeyStore({
    getSetting: (key) => settings.get(key) ?? null,
    setSetting: (key, value) => settings.set(key, value),
    onPendingChanged,
  })
  const browserKeyId = 'a'.repeat(43)
  expect(store.authorizeBrowserKey({ browserKeyId }).status).toBe('pending')
  store.setRequireApproval(false)
  expect(store.authorizeBrowserKey({ browserKeyId }).status).toBe('approved')

  expect(store.listPendingApprovals()).toEqual([])
  expect(onPendingChanged).toHaveBeenLastCalledWith([])
  expect(store.approveBrowserKey(browserKeyId)).toBeNull()
  expect(JSON.parse(settings.get('deviceSessions')!)).toHaveLength(1)
})
