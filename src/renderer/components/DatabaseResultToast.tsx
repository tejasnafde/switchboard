/** Says once, after the restart, how a reclaim or a restore of the database ended. */
import { useEffect, useState } from 'react'
import type { ReclaimResult } from '@shared/storage-reclaim'
import { createRendererLogger } from '../logger'
import { resultLine } from './settings/database-panel-model'
import { Button } from './ui/button'

const log = createRendererLogger('component:database-toast')

export function DatabaseResultToast() {
  const [result, setResult] = useState<ReclaimResult | null>(null)

  useEffect(() => {
    window.api.storage.database
      .status()
      .then((status) => setResult(status.lastResult))
      .catch((err) => log.warn('reading the last database result failed', err))
  }, [])

  if (!result) return null
  const dismiss = () => {
    setResult(null)
    window.api.storage.database.dismissResult().catch((err) => log.warn('dismissing the result failed', err))
  }
  return (
    <div
      className="sb-glass-toast fixed right-4 bottom-[92px] z-[2000] flex max-w-[380px] items-center gap-3 rounded-[12px] px-3.5 py-2.5"
      role="status"
    >
      <span className="text-[12.5px] leading-[1.45] text-[var(--text-primary)]">{resultLine(result)}</span>
      <Button variant="outline" size="sm" onClick={dismiss}>
        Dismiss
      </Button>
    </div>
  )
}
