/**
 * Settings > Storage & data > Database: its size, the one button that makes it
 * smaller, and the backup that leaves. Both restart the app; the work happens
 * before it opens again (`main/storage-reclaim`).
 */
import { useCallback, useEffect, useState } from 'react'
import type { DatabaseStorageStatus, ReclaimActionResult } from '@shared/storage-reclaim'
import { createRendererLogger } from '../../logger'
import { Button } from '../ui/button'
import { confirm, type ConfirmOptions } from '../ui/confirm'
import {
  backupHelp,
  databaseRowView,
  deleteBackupConfirm,
  RECLAIM_CONFIRM,
  restoreConfirm,
  resultLine,
} from './database-panel-model'
import { PanelCard, PanelRow } from './PanelRow'

const log = createRendererLogger('settings:database')

export function DatabasePanel(): React.ReactElement {
  const [status, setStatus] = useState<DatabaseStorageStatus | null>(null)
  const [freeable, setFreeable] = useState<number | null | undefined>(undefined)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const reload = useCallback(async () => {
    try {
      setStatus(await window.api.storage.database.status())
    } catch (err) {
      log.warn('database status failed', err)
      setError('The database could not be measured.')
    }
  }, [])

  const hasBackup = Boolean(status?.backup)
  useEffect(() => void reload(), [reload])
  useEffect(() => {
    if (!status || hasBackup) return
    window.api.storage.database
      .freeable()
      .then(setFreeable)
      .catch((err) => {
        log.warn('estimating the freeable space failed', err)
        setFreeable(null)
      })
    // Only its presence matters: a new size does not need a new estimate.
  }, [status === null, hasBackup])

  const act = async (question: ConfirmOptions, run: () => Promise<ReclaimActionResult>) => {
    if (!(await confirm(question))) return
    setBusy(true)
    setError(null)
    try {
      const result = await run()
      if (!result.ok) setError(result.error)
    } catch (err) {
      log.warn('database action failed', err)
      setError('That did not work. Try again.')
    } finally {
      setBusy(false)
      await reload()
    }
  }

  const row = status ? databaseRowView(status, freeable) : { help: 'Measuring...', canReclaim: false }
  const backup = status?.backup
  const api = window.api.storage.database
  const message = error ?? (status?.lastResult ? resultLine(status.lastResult) : null)
  const failed = error !== null || status?.lastResult?.ok === false

  return (
    <PanelCard>
      <PanelRow
        label="Database"
        help={row.help}
        below={
          message ? (
            <div
              role="status"
              className={`mt-1 text-[12px] leading-[1.45] ${failed ? 'text-[var(--text-error)]' : 'text-[var(--text-secondary)]'}`}
            >
              {message}
            </div>
          ) : null
        }
      >
        <Button
          variant="outline"
          size="sm"
          disabled={!row.canReclaim || busy}
          onClick={() => void act(RECLAIM_CONFIRM, api.reclaim)}
        >
          Reclaim space
        </Button>
      </PanelRow>
      {backup ? (
        <PanelRow
          label="Backup"
          help={backupHelp(backup)}
          info={[
            'If Switchboard does not start, you can put the backup back by hand. First move switchboard.db, switchboard.db-wal and switchboard.db-shm out of the folder. Then rename the backup to switchboard.db.',
            backup.path,
          ]}
        >
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void act(restoreConfirm(backup), api.restore)}
          >
            Go back to it
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void act(deleteBackupConfirm(backup), api.deleteBackup)}
          >
            Delete backup now
          </Button>
        </PanelRow>
      ) : null}
    </PanelCard>
  )
}
