import { useState, useEffect, useCallback, useMemo } from 'react'
import { emitSessionRename } from '../../services/session-events'
import { archivedSubtitle, selectArchivedPage, type ArchivedRow } from './archived-list'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { createRendererLogger } from '../../logger'

const log = createRendererLogger('settings:archived')

/** Settings > Storage & data: archived chats, searchable and paged. */
export function ArchivedPanel() {
  const [archived, setArchived] = useState<ArchivedRow[]>([])
  const [loadingArchived, setLoadingArchived] = useState(false)
  const [archivedQuery, setArchivedQuery] = useState('')
  const [archivedPageNum, setArchivedPageNum] = useState(1)

  const loadArchived = useCallback(async () => {
    setLoadingArchived(true)
    try {
      const rows = await window.api.app.getArchivedConversations()
      setArchived(rows ?? [])
      setArchivedPageNum(1)
    } catch (err) {
      log.warn('could not load archived conversations', err)
      setArchived([])
    } finally {
      setLoadingArchived(false)
    }
  }, [])

  useEffect(() => {
    void loadArchived()
  }, [loadArchived])

  const archivedView = useMemo(
    () => selectArchivedPage(archived, archivedQuery, archivedPageNum),
    [archived, archivedQuery, archivedPageNum],
  )

  const handleUnarchive = useCallback(async (conv: ArchivedRow) => {
    setArchived((prev) => prev.filter((c) => c.id !== conv.id))
    try {
      await window.api.app.unarchiveConversation(conv.id)
      // Trigger sidebar refresh via rename event (same title - just to nudge the list)
      emitSessionRename(conv.id, conv.title)
      // Also dispatch a generic event to prompt project reload
      window.dispatchEvent(new CustomEvent('sidebar-refresh'))
    } catch (err) {
      // Re-sort on the backend's key: appending would put the row last, and
      // with paging, on a different page than the one it was clicked on.
      log.warn('unarchive failed, restoring the row', err)
      setArchived((prev) => [...prev, conv].sort((a, b) => b.updated_at - a.updated_at))
    }
  }, [])

  const now = Date.now()
  return (
    <div className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--bg-surface)]">
      {loadingArchived ? (
        <div className="px-[14px] py-2.5 text-[12px] text-[var(--text-muted)]">Loading...</div>
      ) : archived.length === 0 ? (
        <div className="px-[14px] py-2.5 text-[12px] text-[var(--text-muted)]">
          No archived chats. Archive one from the sidebar.
        </div>
      ) : (
        <>
          <div className="px-[14px] py-2">
            <Input
              aria-label="Search archived chats"
              value={archivedQuery}
              onChange={(e) => {
                setArchivedQuery(e.target.value)
                setArchivedPageNum(1)
              }}
              placeholder="Search archived chats"
              className="h-7 bg-[var(--bg-primary)] text-[12.5px]"
            />
          </div>
          {archivedView.total === 0 ? (
            <div className="border-t border-[var(--border)] px-[14px] py-2.5 text-[12px] text-[var(--text-muted)]">
              No matches for &quot;{archivedQuery.trim()}&quot;.
            </div>
          ) : (
            archivedView.items.map((c) => (
              <div key={c.id} className="flex items-center gap-3 border-t border-[var(--border)] px-[14px] py-2">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-[500]">{c.title}</div>
                  <div className="mt-0.5 truncate text-[12px] text-[var(--text-secondary)]" title={c.project_path}>
                    {archivedSubtitle(c, now)}
                  </div>
                </div>
                {c.agent_type === 'terminal' ? (
                  <span className="shrink-0 text-[11.5px] text-[var(--text-muted)]">Terminal chat, history only</span>
                ) : (
                  <Button variant="outline" size="sm" onClick={() => void handleUnarchive(c)}>
                    Unarchive
                  </Button>
                )}
              </div>
            ))
          )}
          {archivedView.total > 0 && (
            <div className="flex items-center gap-2 border-t border-[var(--border)] px-[14px] py-2 text-[12px] text-[var(--text-muted)]">
              <span className="flex-1 tabular-nums">
                Showing {archivedView.from} to {archivedView.to} of {archivedView.total}
              </span>
              {archivedView.pageCount > 1 && (
                <>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setArchivedPageNum(archivedView.page - 1)}
                    disabled={archivedView.page <= 1}
                  >
                    Previous
                  </Button>
                  <span className="tabular-nums">
                    {archivedView.page} of {archivedView.pageCount}
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setArchivedPageNum(archivedView.page + 1)}
                    disabled={archivedView.page >= archivedView.pageCount}
                  >
                    Next
                  </Button>
                </>
              )}
            </div>
          )}
        </>
      )}
    </div>
  )
}
