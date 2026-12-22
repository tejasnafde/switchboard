vi.mock('electron', () => ({ app: {}, BrowserWindow: class {}, nativeTheme: {} }))
import { describe, expect, it, vi } from 'vitest'
import {
  backupHelp,
  databaseRowView,
  deleteBackupConfirm,
  RECLAIM_CONFIRM,
  restoreConfirm,
  resultLine,
} from '../../src/renderer/components/settings/database-panel-model'
import { progressView } from '../../src/main/storage-reclaim/progress-window'
import type { DatabaseBackupInfo, DatabaseStorageStatus } from '../../src/shared/storage-reclaim'

const GB = 1024 ** 3
const backup: DatabaseBackupInfo = {
  kind: 'before-reclaim',
  bytes: 2 * GB,
  createdAt: Date.UTC(2026, 11, 22, 12),
  deletesAfter: Date.UTC(2026, 11, 29, 12),
  path: '/data/switchboard.db.backup-20261222-120000',
}
const status = (over: Partial<DatabaseStorageStatus> = {}): DatabaseStorageStatus => ({
  bytes: 2 * GB,
  backup: null,
  lastResult: null,
  ...over,
})

describe('the Database card', () => {
  it('offers the button only when there is something to free and no backup', () => {
    expect(databaseRowView(status(), GB)).toEqual({ help: '2.0 GB. About 1.0 GB can be freed.', canReclaim: true })
    expect(databaseRowView(status(), undefined).canReclaim).toBe(false)
    expect(databaseRowView(status(), 1024).canReclaim).toBe(false)
    expect(databaseRowView(status(), null).canReclaim).toBe(true)
    expect(databaseRowView(status({ backup }), GB).canReclaim).toBe(false)
  })

  it('says when the backup goes, and that only then the space is back', () => {
    expect(backupHelp(backup)).toMatch(
      /comes back fully when it is gone\. It is deleted by itself after the app has started well on 3 days, not before /,
    )
    expect(backupHelp({ ...backup, deletesAfter: null, createdAt: 0 })).toContain('stays until you delete it')
  })

  it('says in plain words that newer messages are only in the file a restore replaced', () => {
    const replaced: DatabaseBackupInfo = { ...backup, kind: 'before-restore', deletesAfter: null }
    expect(backupHelp(replaced)).toContain('are only in this file. It stays until you delete it.')
    expect(deleteBackupConfirm(replaced).body).toContain('Deleting it deletes those messages for good.')
    expect(deleteBackupConfirm({ ...replaced, kind: 'unknown' }).body).toContain('nowhere else')
    expect(deleteBackupConfirm(backup).body).not.toContain('only in this file')
  })

  it('warns about what is lost before each restart', () => {
    expect(RECLAIM_CONFIRM.body).toContain('older version')
    expect(restoreConfirm(backup).body).toContain('Messages and settings from after that are not in it')
  })

  it('reports how it ended', () => {
    const at = 1
    expect(resultLine({ action: 'reclaim', ok: true, at, beforeBytes: 2 * GB, afterBytes: GB })).toBe(
      'The database went from 2.0 GB to 1.0 GB.',
    )
    expect(resultLine({ action: 'reclaim', ok: false, at, error: 'The disk is full.' })).toBe(
      'Space was not reclaimed. The disk is full.',
    )
  })
})

it('the progress window names the step and never goes back', () => {
  expect(progressView({ stage: 'messages', fraction: 0.5 }).text).toBe('Step 3 of 6: Compressing tool results, 50%')
  expect(progressView({ stage: 'messages', fraction: 1 }).value).toBeLessThanOrEqual(
    progressView({ stage: 'search', fraction: null }).value,
  )
})
