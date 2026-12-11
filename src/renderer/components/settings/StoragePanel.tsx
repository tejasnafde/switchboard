/**
 * Settings > Storage & data: how much of this computer Switchboard uses, and the two
 * ways to make it smaller.
 *
 * The sizes are measured in the main process, one folder at a time, so this
 * panel only asks and waits. Every decision about what a row offers and what
 * its confirm says comes from `storage-panel-model`.
 */
import { useCallback, useEffect, useState } from 'react'
import type { StorageItemId, StorageUsage } from '@shared/storage-usage'
import { isClearableStorageId, isRemovableStorageId } from '@shared/storage-usage'
import { MachineScopeChip } from './MachineScopeChip'
import { createRendererLogger } from '../../logger'
import { confirm } from '../ui/confirm'
import { Button } from '../ui/button'
import {
  clearConfirmCopy,
  freedLine,
  removeConfirmCopy,
  storageRowViews,
  storageTotalLabel,
  type StorageRowView,
} from './storage-panel-model'

const log = createRendererLogger('settings:storage')

export function StoragePanel(): React.ReactElement {
  const [usage, setUsage] = useState<StorageUsage | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [busy, setBusy] = useState<StorageItemId | null>(null)
  const [machineId, setMachineId] = useState('local')

  const reload = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setUsage(await window.api.storage.usage(machineId))
    } catch (err) {
      log.warn('storage usage failed', err)
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [machineId])

  useEffect(() => {
    void reload()
  }, [reload])

  const act = useCallback(
    async (row: StorageRowView) => {
      const copy = row.action === 'clear' ? clearConfirmCopy(row) : removeConfirmCopy(row)
      if (!(await confirm({ ...copy, destructive: row.action === 'remove' }))) return
      setBusy(row.id)
      setNote(null)
      setError(null)
      try {
        const result =
          row.action === 'clear' && isClearableStorageId(row.id)
            ? await window.api.storage.clearCache(row.id, machineId)
            : isRemovableStorageId(row.id)
              ? await window.api.storage.removeFeature(row.id, machineId)
              : { ok: false as const, error: 'Nothing to free here.' }
        if (result.ok) setNote(freedLine(result.freedBytes))
        else setError(result.error)
      } catch (err) {
        log.warn('storage action failed', err)
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setBusy(null)
        await reload()
      }
    },
    [reload, machineId],
  )

  const rows = usage ? storageRowViews(usage) : []

  return (
    <div>
      <div className="mb-2 flex items-center gap-3">
        <MachineScopeChip value={machineId} onPick={setMachineId} />
        <span className="flex-1" />
        <span className="text-[12px] tabular-nums text-[var(--text-secondary)]">
          {usage ? storageTotalLabel(usage) : loading ? 'Measuring...' : 'Not measured yet'}
        </span>
        <Button variant="ghost" size="sm" disabled={loading} onClick={() => void reload()}>
          {loading ? 'Measuring...' : 'Refresh'}
        </Button>
      </div>
      {error ? <p className="mb-2 text-[12.5px] text-[var(--text-error)]">{error}</p> : null}
      {note ? <p className="mb-2 text-[12.5px] text-[var(--text-secondary)]">{note}</p> : null}
      <div className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--bg-surface)]">
        {rows.length === 0 && (
          <div className="px-[14px] py-2.5 text-[12px] text-[var(--text-muted)]">
            {loading ? 'Measuring...' : 'Nothing measured yet.'}
          </div>
        )}
        {rows.map((row) => (
          <div
            key={row.id}
            className="flex items-center gap-4 border-t border-[var(--border)] px-[14px] py-2.5 first:border-t-0"
          >
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-[500]">{row.label}</div>
              <div className="mt-0.5 truncate text-[12px] leading-4 text-[var(--text-secondary)]">
                {row.description}
              </div>
            </div>
            <div
              title={row.paths.join('\n')}
              className="shrink-0 whitespace-nowrap text-[12.5px] tabular-nums text-[var(--text-secondary)]"
            >
              {row.size}
            </div>
            <div className="flex w-[76px] shrink-0 justify-end">
              {row.action === 'none' ? null : (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!row.actionEnabled || busy !== null}
                  onClick={() => void act(row)}
                >
                  {busy === row.id ? 'Working...' : row.action === 'clear' ? 'Clear' : 'Remove'}
                </Button>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
