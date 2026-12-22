/**
 * Per-file diff card rendered inline in the chat. One card per
 * file an agent changed during a turn (derived from a git checkpoint, so it
 * works for every provider). The user can keep or revert each hunk; on Apply
 * the resolved content is written back to disk.
 *
 * The diff math (build / accept-reject / reconstruct content) comes from the
 * unit-tested `fileDiffResolve` helpers, which wrap @pierre/diffs. Rendering
 * is a plain unified-diff view themed with our CSS variables (no shadow DOM)
 * so dark / light / translucent all flow through `theme-store`.
 */
import { memo, useMemo, useState } from 'react'
import type { FileDiffAttachment } from '@shared/types'
import type { FileDiffOmission } from '@shared/provider-events'
import { FILE_DIFF_OMITTED_NOTICE, fileDiffOmittedCounts } from '@shared/file-diff-storage'
import { createRendererLogger } from '../../logger'
import { useRenderCount } from '../../services/render-counter'
import { buildFileDiff, hunkRows, applyHunkDecision, resolvedContent } from './file-diff-resolve'
import { fileDiffNoRevertMessage } from '@shared/file-diff-revert'

const log = createRendererLogger('chat:file-diff-card')

type BuiltFileDiff = ReturnType<typeof buildFileDiff>
const DIFF_CACHE_MAX = 64
const diffCache = new Map<string, BuiltFileDiff | null>()

function cachedBuildFileDiff(relPath: string, oldContent: string, newContent: string): BuiltFileDiff | null {
  const key = `${relPath}\0${oldContent.length}\0${newContent.length}\0${oldContent}\0${newContent}`
  if (diffCache.has(key)) {
    const hit = diffCache.get(key) ?? null
    diffCache.delete(key)
    diffCache.set(key, hit)
    return hit
  }
  let built: BuiltFileDiff | null
  try {
    built = buildFileDiff(relPath, oldContent, newContent)
  } catch (err) {
    log.warn('failed to build file diff', { relPath, err })
    built = null
  }
  diffCache.set(key, built)
  if (diffCache.size > DIFF_CACHE_MAX) {
    const oldest = diffCache.keys().next().value
    if (oldest !== undefined) diffCache.delete(oldest)
  }
  return built
}

export type FileDiffResolveStatus = 'accepted' | 'rejected' | 'partial'

interface Props {
  fileDiff: FileDiffAttachment
  /**
   * Called when the user decides. `contentToWrite` is the resolved file bytes
   * to write to disk, or null when no write is needed (kept as-is). The parent
   * persists the new status on the message.
   */
  onResolve?: (status: FileDiffResolveStatus, contentToWrite: string | null) => void | Promise<void>
}

const KIND_LABEL: Record<FileDiffAttachment['changeKind'], string> = {
  add: 'added',
  modify: 'modified',
  delete: 'deleted',
}

/**
 * A card the user can review, or, when "Keep file diffs" was off at the time
 * of the edit, the counted card that says why there is nothing to review.
 */
export const FileDiffCard = memo(function FileDiffCard(props: Props): React.ReactElement {
  useRenderCount('FileDiffCard')
  const omitted = props.fileDiff.diffOmitted
  return omitted ? (
    <OmittedFileDiffCard fileDiff={props.fileDiff} omission={omitted} />
  ) : (
    <FullFileDiffCard {...props} />
  )
})

/** Path, change kind and line counts: all that was kept of this edit. */
function OmittedFileDiffCard({
  fileDiff,
  omission,
}: {
  fileDiff: FileDiffAttachment
  omission: FileDiffOmission
}): React.ReactElement {
  return (
    <div
      style={{
        border: '1px solid var(--border)',
        borderRadius: 8,
        overflow: 'hidden',
        fontSize: 12,
        background: 'var(--bg-secondary)',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '6px 10px',
          background: 'var(--bg-tertiary)',
        }}
      >
        <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 600 }}>{fileDiff.relPath}</span>
        <span style={{ opacity: 0.6 }}>{KIND_LABEL[fileDiff.changeKind]}</span>
        <span style={{ flex: 1 }} />
        <span style={{ color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>
          {fileDiffOmittedCounts(omission)}
        </span>
      </div>
      <div style={{ padding: '6px 10px', color: 'var(--text-muted)', fontSize: 11 }}>
        {FILE_DIFF_OMITTED_NOTICE} Switchboard kept the path and the line counts of this edit, so there is no diff to
        read and no revert.
        {fileDiff.noRevert && fileDiff.noRevert !== 'unknown' && ` ${fileDiffNoRevertMessage(fileDiff.noRevert)}`}
      </div>
    </div>
  )
}

function FullFileDiffCard({ fileDiff, onResolve }: Props): React.ReactElement {
  const { relPath, oldContent, newContent, changeKind, status, noRevert } = fileDiff

  // Per-hunk decision over ORIGINAL hunk indices. Default = keep the change.
  const [reverted, setReverted] = useState<Record<number, boolean>>({})
  const resolved = status !== 'pending'

  // Resolved cards start collapsed - decision is made, they're just history.
  // Pending cards start expanded so the user sees what needs reviewing.
  const [collapsed, setCollapsed] = useState(resolved)
  // Defer building diff metadata and mounting hunk rows until the card has
  // been expanded at least once; resolved cards scrolling past stay lightweight.
  const [hasOpened, setHasOpened] = useState(!resolved)
  const toggleCollapsed = () => {
    setCollapsed((c) => {
      if (c) setHasOpened(true)
      return !c
    })
  }

  // Build diff metadata once per (old,new), backed by LRU cache across remounts.
  const metadata = useMemo(() => {
    if (!hasOpened) return null
    return cachedBuildFileDiff(relPath, oldContent, newContent)
  }, [hasOpened, relPath, oldContent, newContent])

  // The code block's Wrap control: off scrolls long lines sideways, on wraps them.
  const [wrap, setWrap] = useState(false)
  const [writing, setWriting] = useState<'keep' | 'reject' | 'apply' | null>(null)
  const [writeError, setWriteError] = useState<string | null>(null)

  const hunkCount = metadata?.hunks.length ?? 0

  function computeResolved(reverts: Record<number, boolean>): { content: string; status: FileDiffResolveStatus } {
    if (!metadata) return { content: newContent, status: 'accepted' }
    const revertIndices = Object.keys(reverts)
      .filter((k) => reverts[Number(k)])
      .map(Number)
    if (revertIndices.length === 0) return { content: newContent, status: 'accepted' }
    // Apply reverts from highest hunk index down so collapsing a later hunk
    // doesn't shift the indices of earlier ones.
    let fd = metadata
    for (const i of revertIndices.sort((a, b) => b - a)) {
      fd = applyHunkDecision(fd, i, 'reject')
    }
    const content = resolvedContent(fd)
    const allReverted = revertIndices.length === hunkCount
    return { content, status: allReverted ? 'rejected' : 'partial' }
  }

  // Live buttons during a write invite a write-then-delete race on the same
  // file. On failure the card stays actionable, but now says why.
  const apply = (which: 'keep' | 'reject' | 'apply', reverts: Record<number, boolean>) => {
    if (writing) return
    setWriting(which)
    setWriteError(null)
    const { content, status: s } = computeResolved(reverts)
    // Accepted = disk already holds newContent → no write needed (null).
    Promise.resolve(onResolve?.(s, s === 'accepted' ? null : content))
      .then(() => setCollapsed(true))
      .catch((err) => {
        log.warn('resolve failed, card stays actionable', { relPath, err })
        setWriteError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => setWriting(null))
  }

  const keepAll = () => apply('keep', {})
  const rejectAll = () => apply('reject', Object.fromEntries(Array.from({ length: hunkCount }, (_, i) => [i, true])))
  const toggleHunk = (i: number) => setReverted((r) => ({ ...r, [i]: !r[i] }))

  return (
    <div
      data-context-source="chat-message"
      style={{
        width: '100%',
        // A long line must scroll inside the card, never widen it past the chat and get clipped.
        minWidth: 0,
        maxWidth: '100%',
        border: '1px solid var(--border)',
        borderRadius: 8,
        margin: '6px 0',
        overflow: 'hidden',
        background: 'var(--bg-secondary)',
        fontSize: 12,
      }}
    >
      {/* Header - full row is clickable to toggle */}
      <div
        role="button"
        tabIndex={0}
        className="sb-tr-quick"
        onClick={toggleCollapsed}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') toggleCollapsed()
        }}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '6px 10px',
          borderBottom: collapsed ? '1px solid transparent' : '1px solid var(--border)',
          background: 'var(--bg-tertiary)',
          cursor: 'pointer',
          userSelect: 'none',
        }}
      >
        <span
          className="sb-tr-turn"
          style={{
            color: 'var(--text-muted)',
            fontSize: 10,
            width: 14,
            flexShrink: 0,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            transform: collapsed ? 'rotate(0deg)' : 'rotate(90deg)',
          }}
        >
          ›
        </span>
        <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 600 }}>{relPath}</span>
        <span style={{ opacity: 0.6 }}>{KIND_LABEL[changeKind]}</span>
        <span style={{ flex: 1 }} />
        {!collapsed && metadata != null && (
          <span className="file-diff-actions" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="code-wrap-btn"
              aria-pressed={wrap}
              aria-label={`Wrap lines in ${relPath}`}
              onClick={() => setWrap((was) => !was)}
            >
              Wrap
            </button>
          </span>
        )}
        {resolved ? (
          <StatusBadge status={status} />
        ) : (
          // stopPropagation so clicking a button doesn't also toggle collapse
          <div style={{ display: 'flex', gap: 6 }} onClick={(e) => e.stopPropagation()}>
            <button style={btnStyle} onClick={keepAll} disabled={writing !== null}>
              {writing === 'keep' ? 'Keeping…' : 'Keep all'}
            </button>
            {!noRevert && (
              <button style={btnStyle} onClick={rejectAll} disabled={writing !== null}>
                {writing === 'reject' ? 'Rejecting…' : 'Reject all'}
              </button>
            )}
            {!noRevert && Object.values(reverted).some(Boolean) && (
              <button
                style={{ ...btnStyle, borderColor: 'var(--accent)', color: 'var(--accent)' }}
                onClick={() => apply('apply', reverted)}
                disabled={writing !== null}
              >
                {writing === 'apply' ? 'Applying…' : 'Apply'}
              </button>
            )}
          </div>
        )}
      </div>

      {noRevert && !resolved && (
        <div
          style={{
            padding: '5px 10px',
            borderBottom: '1px solid var(--border)',
            color: 'var(--text-muted)',
            fontSize: 11,
          }}
        >
          {fileDiffNoRevertMessage(noRevert)}
        </div>
      )}

      {writeError && (
        <div
          style={{
            padding: '5px 10px',
            borderBottom: '1px solid var(--border)',
            color: 'var(--text-error)',
            fontSize: 11,
          }}
        >
          Could not save: {writeError}
        </div>
      )}

      {/* Collapsible body - grid trick animates height without knowing it */}
      {hasOpened && (
        <div
          className="sb-tr-reveal"
          style={{
            display: 'grid',
            gridTemplateColumns: 'minmax(0, 1fr)',
            gridTemplateRows: collapsed ? '0fr' : '1fr',
          }}
        >
          <div style={{ overflow: 'hidden' }}>
            {/* Hunks - bounded height with scroll so a large diff stays usable */}
            {metadata == null ? (
              <div style={{ padding: 10, opacity: 0.6 }}>Unable to render diff for this file.</div>
            ) : (
              <div style={{ maxHeight: 460, overflowY: 'auto' }}>
                {metadata.hunks.map((_, hunkIndex) => (
                  <HunkBlock
                    key={hunkIndex}
                    rows={hunkRows(metadata, hunkIndex)}
                    reverted={!!reverted[hunkIndex]}
                    wrap={wrap}
                    disabled={resolved || noRevert !== undefined}
                    onToggle={() => toggleHunk(hunkIndex)}
                  />
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function StatusBadge({ status }: { status: FileDiffAttachment['status'] }): React.ReactElement {
  const map: Record<string, { label: string; color: string }> = {
    accepted: { label: '✓ kept', color: 'var(--text-success)' },
    rejected: { label: '↩ reverted', color: 'var(--text-error)' },
    partial: { label: '◐ partial', color: 'var(--accent)' },
    pending: { label: 'pending', color: 'var(--text-muted)' },
  }
  const { label, color } = map[status] ?? map.pending
  return <span style={{ color, fontWeight: 600 }}>{label}</span>
}

function HunkBlock({
  rows,
  reverted,
  wrap,
  disabled,
  onToggle,
}: {
  rows: ReturnType<typeof hunkRows>
  reverted: boolean
  wrap: boolean
  disabled: boolean
  onToggle: () => void
}): React.ReactElement {
  return (
    <div style={{ opacity: reverted ? 0.45 : 1 }}>
      <div
        style={{
          display: 'flex',
          justifyContent: 'flex-end',
          padding: '2px 8px',
          background: 'var(--bg-primary)',
          borderTop: '1px solid var(--border)',
        }}
      >
        {!disabled && (
          <button style={miniBtnStyle} onClick={onToggle}>
            {reverted ? 'Undo revert' : 'Revert hunk'}
          </button>
        )}
      </div>
      <pre
        style={{
          margin: 0,
          fontFamily: 'var(--font-mono)',
          fontSize: 12,
          lineHeight: 1.5,
          overflowX: wrap ? 'hidden' : 'auto',
          whiteSpace: wrap ? 'pre-wrap' : 'pre',
        }}
      >
        {rows.map((row, i) => (
          <div
            key={i}
            style={{
              display: 'flex',
              // Unwrapped, grow to the longest line so the +/- background
              // extends across the full horizontal scroll, not just the visible width.
              width: wrap ? '100%' : 'max-content',
              minWidth: '100%',
              background:
                row.kind === 'add'
                  ? 'var(--diff-add-bg, rgba(46,160,67,0.15))'
                  : row.kind === 'del'
                    ? 'color-mix(in srgb, var(--error) 15%, transparent)'
                    : 'transparent',
            }}
          >
            <span style={{ width: 18, textAlign: 'center', opacity: 0.7, userSelect: 'none', flexShrink: 0 }}>
              {row.kind === 'add' ? '+' : row.kind === 'del' ? '−' : ' '}
            </span>
            <span style={{ padding: '0 8px' }}>{row.text || ' '}</span>
          </div>
        ))}
      </pre>
    </div>
  )
}

const btnStyle: React.CSSProperties = {
  background: 'var(--bg-secondary)',
  color: 'var(--text-primary)',
  border: '1px solid var(--border)',
  borderRadius: 4,
  padding: '2px 8px',
  fontSize: 11,
  cursor: 'pointer',
}

const miniBtnStyle: React.CSSProperties = {
  background: 'transparent',
  color: 'var(--text-secondary)',
  border: '1px solid var(--border)',
  borderRadius: 4,
  padding: '1px 6px',
  fontSize: 10,
  cursor: 'pointer',
}
