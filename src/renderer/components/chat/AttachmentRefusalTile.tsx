/**
 * A file the composer did not attach, as a tile in the attachments row: a
 * dimmed thumb, the name, and the reason in the error colour (with Retry when
 * its save failed). It is never sent and does not block Send.
 */
import { useEffect, useState } from 'react'
import { imageTypeOf } from '@shared/image-resize'
import { cn } from '../../lib/utils'
import { CloseIcon } from './chat-icons'

const focusRing = 'outline-none focus-visible:ring-2 focus-visible:ring-ring'

/** `report.final.PDF` -> `PDF`; at most 4 letters, so it fits the 32px thumb. */
export function extensionLabel(name: string): string {
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return 'FILE'
  return name.slice(dot + 1, dot + 5).toUpperCase()
}

function useImagePreview(file: File | undefined): string | null {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    if (!file || !imageTypeOf(file).startsWith('image/') || typeof URL.createObjectURL !== 'function') return
    const next = URL.createObjectURL(file)
    setUrl(next)
    return () => {
      URL.revokeObjectURL(next)
      setUrl(null)
    }
  }, [file])
  return url
}

export function AttachmentRefusalTile({
  name,
  reason,
  file,
  onRetry,
  retrying = false,
  onRemove,
}: {
  name: string
  reason: string
  file?: File
  /** Present for a save failure: the accent Retry after the reason. */
  onRetry?: () => void
  retrying?: boolean
  onRemove: () => void
}) {
  const preview = useImagePreview(file)
  const [broken, setBroken] = useState(false)
  return (
    <div
      data-attachment-refusal
      title={`${name} was not attached: ${reason}`}
      className="flex h-[40px] max-w-[240px] min-w-0 items-center gap-[8px] rounded-[6px] bg-[var(--bg-tertiary)] pr-[2px] pl-[4px] text-[12px] leading-[15px]"
    >
      <div
        aria-hidden
        className="grid h-[32px] w-[32px] shrink-0 place-items-center overflow-hidden rounded-[4px] bg-[var(--bg-secondary)] text-[9px] font-[600] text-[var(--text-muted)] opacity-50 shadow-[inset_0_0_0_1px_var(--border)]"
      >
        {preview && !broken ? (
          <img src={preview} alt="" className="h-full w-full object-cover" onError={() => setBroken(true)} />
        ) : (
          extensionLabel(name)
        )}
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-[var(--text-primary)]">{name}</span>
        <span className="flex min-w-0 items-center text-[11px] text-[var(--text-error)] [font-variant-numeric:tabular-nums]">
          <span className="truncate">{reason}</span>
          {onRetry && (
            <button
              type="button"
              disabled={retrying}
              onClick={onRetry}
              className={cn(
                'ml-[4px] shrink-0 cursor-pointer rounded-[3px] border-0 bg-transparent p-0 text-[11px] text-[var(--accent)] [font-family:inherit] disabled:cursor-default disabled:opacity-50',
                focusRing,
              )}
            >
              {retrying ? 'Retrying' : 'Retry'}
            </button>
          )}
        </span>
      </div>
      <button
        type="button"
        aria-label={`Remove ${name}`}
        onClick={onRemove}
        className={cn(
          'grid h-[20px] w-[20px] shrink-0 cursor-pointer place-items-center rounded-[4px] border-0 bg-transparent p-0 text-[var(--text-muted)] hover:text-[var(--text-primary)]',
          focusRing,
        )}
      >
        <CloseIcon size={10} />
      </button>
    </div>
  )
}
