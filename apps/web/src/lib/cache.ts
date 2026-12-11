/**
 * Opt-in IndexedDB read-only cache for asleep/offline machines.
 *
 * Rules:
 * - Active ONLY when "Remember this browser" is checked.
 * - Keeps project lists, conversation lists, and up to 20 recently opened
 *   transcripts per machine, capped at 50 MB total (LRU evicted).
 * - Wiped immediately on sign-out, close code 4001 (revoked), or "Clear local data".
 */
import type { ChatMessage, ConversationRow, Project } from '@shared/types'
import { clearStoredBrowserKey } from './browser-key'

const CACHE_DB_NAME = 'switchboard-web-cache'
const STORE_MACHINES = 'machines'
const STORE_TRANSCRIPTS = 'transcripts'
export const MAX_CACHED_TRANSCRIPTS_PER_MACHINE = 20
export const MAX_CACHE_BYTES = 50 * 1024 * 1024

export interface CachedMachineSnapshot {
  machineId: string
  projects: Project[]
  conversations: ConversationRow[]
  updatedAt: number
}

export interface CachedTranscript {
  key: string // `${machineId}:${conversationId}`
  machineId: string
  conversationId: string
  messages: ChatMessage[]
  byteSize: number
  accessedAt: number
}

function openCacheDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(CACHE_DB_NAME, 1)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE_MACHINES)) {
        db.createObjectStore(STORE_MACHINES, { keyPath: 'machineId' })
      }
      if (!db.objectStoreNames.contains(STORE_TRANSCRIPTS)) {
        db.createObjectStore(STORE_TRANSCRIPTS, { keyPath: 'key' })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('Failed to open web cache DB'))
  })
}

export async function saveMachineSnapshot(enabled: boolean, snapshot: CachedMachineSnapshot): Promise<void> {
  if (!enabled || typeof indexedDB === 'undefined') return
  const db = await openCacheDb()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_MACHINES, 'readwrite')
      tx.objectStore(STORE_MACHINES).put(snapshot)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error ?? new Error('Failed to write machine snapshot'))
    })
  } finally {
    db.close()
  }
}

export async function loadAllMachineSnapshots(enabled: boolean): Promise<CachedMachineSnapshot[]> {
  if (!enabled || typeof indexedDB === 'undefined') return []
  const db = await openCacheDb()
  try {
    return await new Promise<CachedMachineSnapshot[]>((resolve, reject) => {
      const tx = db.transaction(STORE_MACHINES, 'readonly')
      const req = tx.objectStore(STORE_MACHINES).getAll()
      req.onsuccess = () => resolve((req.result as CachedMachineSnapshot[]) ?? [])
      req.onerror = () => reject(req.error ?? new Error('Failed to read cached machines'))
    })
  } finally {
    db.close()
  }
}

/** Pure LRU eviction selector: caps 20 transcripts per machine and 50 MB total. */
export function selectTranscriptKeysToEvict(
  entries: readonly Pick<CachedTranscript, 'key' | 'machineId' | 'byteSize' | 'accessedAt'>[],
  maxPerMachine = MAX_CACHED_TRANSCRIPTS_PER_MACHINE,
  maxTotalBytes = MAX_CACHE_BYTES,
): string[] {
  const toEvict = new Set<string>()
  const byMachine = new Map<string, Array<Pick<CachedTranscript, 'key' | 'machineId' | 'byteSize' | 'accessedAt'>>>()
  for (const e of entries) {
    const list = byMachine.get(e.machineId) ?? []
    list.push(e)
    byMachine.set(e.machineId, list)
  }
  for (const list of byMachine.values()) {
    list.sort((a, b) => b.accessedAt - a.accessedAt)
    for (let i = maxPerMachine; i < list.length; i++) {
      toEvict.add(list[i].key)
    }
  }
  const remaining = entries.filter((e) => !toEvict.has(e.key)).sort((a, b) => b.accessedAt - a.accessedAt)
  let runningBytes = 0
  for (const e of remaining) {
    runningBytes += e.byteSize
    if (runningBytes > maxTotalBytes) toEvict.add(e.key)
  }
  return [...toEvict]
}

export async function saveCachedTranscript(
  enabled: boolean,
  machineId: string,
  conversationId: string,
  messages: ChatMessage[],
): Promise<void> {
  if (!enabled || typeof indexedDB === 'undefined') return
  const key = `${machineId}:${conversationId}`
  const byteSize = new TextEncoder().encode(JSON.stringify(messages)).byteLength
  const entry: CachedTranscript = {
    key,
    machineId,
    conversationId,
    messages,
    byteSize,
    accessedAt: Date.now(),
  }
  const db = await openCacheDb()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_TRANSCRIPTS, 'readwrite')
      const store = tx.objectStore(STORE_TRANSCRIPTS)
      store.put(entry)
      const allReq = store.getAll()
      allReq.onsuccess = () => {
        const all = (allReq.result as CachedTranscript[]) ?? []
        const evict = selectTranscriptKeysToEvict(all)
        for (const k of evict) store.delete(k)
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error ?? new Error('Failed to write cached transcript'))
    })
  } finally {
    db.close()
  }
}

export async function loadCachedTranscript(
  enabled: boolean,
  machineId: string,
  conversationId: string,
): Promise<ChatMessage[] | null> {
  if (!enabled || typeof indexedDB === 'undefined') return null
  const db = await openCacheDb()
  try {
    return await new Promise<ChatMessage[] | null>((resolve, reject) => {
      const tx = db.transaction(STORE_TRANSCRIPTS, 'readonly')
      const req = tx.objectStore(STORE_TRANSCRIPTS).get(`${machineId}:${conversationId}`)
      req.onsuccess = () => {
        const found = req.result as CachedTranscript | undefined
        resolve(found ? found.messages : null)
      }
      req.onerror = () => reject(req.error ?? new Error('Failed to read cached transcript'))
    })
  } finally {
    db.close()
  }
}

export async function clearWebCache(): Promise<void> {
  if (typeof indexedDB === 'undefined') return
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase(CACHE_DB_NAME)
    req.onsuccess = () => resolve()
    req.onerror = () => resolve()
    req.onblocked = () => resolve()
  })
}

/** Wipe all browser-stored transcripts, project snapshots, and WebCrypto keys. */
export async function clearAllLocalWebData(): Promise<void> {
  await Promise.all([clearWebCache(), clearStoredBrowserKey()])
}
