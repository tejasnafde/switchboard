/**
 * What Switchboard keeps in its user data folder, as data.
 *
 * Settings > Storage lists one row per item here, the backend measures the
 * same list, and the tests read it, so a row cannot be shown without being
 * measured or measured without being named. Every path is relative to the
 * user data folder, which is the only folder this feature ever reads: a
 * caller can neither name nor measure a path of its own.
 *
 * `kind` decides what the row offers:
 * - `data`   the user's own work. Size only, never removed from here.
 * - `cache`  rebuilt by the program that filled it. Offers Clear.
 * - `feature` downloaded on demand. Offers Remove, and the feature downloads
 *            it again the next time it is used.
 */

export type StorageItemId = 'database' | 'ideCache' | 'codeServer' | 'whisper' | 'appCache' | 'logs'

export type StorageItemKind = 'data' | 'cache' | 'feature'

export interface StorageItemSpec {
  id: StorageItemId
  label: string
  /** One sentence on what fills this folder and what removing it costs. */
  description: string
  kind: StorageItemKind
  /**
   * The folders this row measures, each as path segments under the user data
   * folder. The row shows their total, so every byte the page names is
   * accounted for.
   */
  folders: readonly (readonly string[])[]
  /**
   * The folders a Clear actually empties, when they are not the whole row.
   * The editor's partition also holds its settings, sign-in and open files,
   * which Clear leaves alone, so what it frees is measured over this list
   * rather than over the row.
   */
  clearedFolders?: readonly (readonly string[])[]
}

export const STORAGE_ITEMS: readonly StorageItemSpec[] = [
  {
    id: 'database',
    label: 'Chats and history',
    description: 'The database: every chat, message, card and board. Remove chats from Archive & data instead.',
    kind: 'data',
    folders: [['data']],
  },
  {
    id: 'ideCache',
    label: 'Editor data',
    description:
      'What the embedded editor keeps for this Mac. Clear empties only its caches; its settings, extensions and open files stay.',
    kind: 'cache',
    folders: [['Partitions', 'ide']],
    clearedFolders: [
      ['Partitions', 'ide', 'Cache'],
      ['Partitions', 'ide', 'Code Cache'],
      ['Partitions', 'ide', 'GPUCache'],
      ['Partitions', 'ide', 'DawnCache'],
      ['Partitions', 'ide', 'DawnGraphiteCache'],
      ['Partitions', 'ide', 'Service Worker', 'CacheStorage'],
    ],
  },
  {
    id: 'appCache',
    label: 'App cache',
    description: 'What the app window caches. Switchboard fills it again on its own.',
    kind: 'cache',
    folders: [['Cache'], ['Code Cache'], ['GPUCache'], ['DawnCache'], ['DawnGraphiteCache']],
  },
  {
    id: 'codeServer',
    label: 'Editor',
    description: 'The editor program and its extensions. Switchboard downloads them again when you open the editor.',
    kind: 'feature',
    folders: [['code-server']],
  },
  {
    id: 'whisper',
    label: 'Dictation',
    description: 'The dictation program and its models. Switchboard downloads them again when you dictate.',
    kind: 'feature',
    folders: [['whisper']],
  },
  {
    id: 'logs',
    label: 'Logs',
    description: 'Diagnostic logs. Switchboard keeps seven days and removes the rest on its own.',
    kind: 'data',
    folders: [['logs']],
  },
] as const

const BY_ID = new Map<StorageItemId, StorageItemSpec>(STORAGE_ITEMS.map((item) => [item.id, item]))

export function storageItemSpec(id: StorageItemId): StorageItemSpec | undefined {
  return BY_ID.get(id)
}

export function isStorageItemId(value: unknown): value is StorageItemId {
  return typeof value === 'string' && BY_ID.has(value as StorageItemId)
}

/** A cache a Clear action can empty. */
export type ClearableStorageId = Extract<StorageItemId, 'ideCache' | 'appCache'>

/** A download a Remove action can delete, because its feature fetches it again. */
export type RemovableStorageId = Extract<StorageItemId, 'codeServer' | 'whisper'>

export function isClearableStorageId(value: unknown): value is ClearableStorageId {
  return value === 'ideCache' || value === 'appCache'
}

export function isRemovableStorageId(value: unknown): value is RemovableStorageId {
  return value === 'codeServer' || value === 'whisper'
}

export interface StorageItemUsage {
  id: StorageItemId
  /** Bytes on disk, 0 for folders that are not there, null when a measure failed. */
  bytes: number | null
  /** The absolute folders, so the row can say where they are. */
  paths: string[]
}

export interface StorageUsage {
  userDataPath: string
  measuredAt: number
  items: StorageItemUsage[]
}

/** What the page shows as the total. A row that could not be measured counts as nothing. */
export function storageTotalBytes(usage: Pick<StorageUsage, 'items'>): number {
  return usage.items.reduce((sum, item) => sum + (item.bytes ?? 0), 0)
}

/** The rows in catalogue order, largest kinds kept where the catalogue put them. */
export function storageRows(usage: Pick<StorageUsage, 'items'>): Array<StorageItemSpec & StorageItemUsage> {
  const byId = new Map(usage.items.map((item) => [item.id, item]))
  return STORAGE_ITEMS.flatMap((spec) => {
    const measured = byId.get(spec.id)
    return measured ? [{ ...spec, ...measured }] : []
  })
}

/**
 * What a Clear or a Remove answers. `freedBytes` is measured, never
 * estimated, and null when the folder could not be measured before the
 * action: the action still ran, its size is simply not known.
 */
export type StorageActionResult = { ok: true; freedBytes: number | null } | { ok: false; error: string }
