import { clearStoredBrowserKey, REMEMBER_PREF_KEY } from './browser-key'

/** The IndexedDB cache an earlier web client kept; deleted on sign-out too. */
const LEGACY_CACHE_DB = 'switchboard-web-cache'

/** Sign-out and revocation: drop this browser's key, its cached machine lists,
 *  the app's stored preferences and drafts. Keeps only the Remember choice. */
export async function clearAllLocalWebData(): Promise<void> {
  const remember = localStorage.getItem(REMEMBER_PREF_KEY)
  localStorage.clear()
  sessionStorage.clear()
  if (remember !== null) localStorage.setItem(REMEMBER_PREF_KEY, remember)
  await clearStoredBrowserKey()
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase(LEGACY_CACHE_DB)
    req.onsuccess = req.onerror = req.onblocked = () => resolve()
  })
}
