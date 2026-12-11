/**
 * The Context Panel's Diff tab: the working tree's +N -M, then every file an
 * agent changed in this chat, newest first, as the same review cards the chat
 * shows (keep or revert each hunk). A row opens its card; one card shows at a
 * time.
 */
import { useEffect, useMemo, useState } from 'react'
import { createRendererLogger } from '../../logger'
import { useAgentStore } from '../../stores/agent-store'
import { chatFileDiffRows, diffTotals } from '../../services/context-diff'
import { resolveFileDiff } from '../../services/file-diff-decision'
import { cn } from '../../lib/utils'
import { FileDiffCard } from '../chat/FileDiffCard'
import type { ChatMessage } from '@shared/types'

const log = createRendererLogger('context:diff')

const NO_MESSAGES: ChatMessage[] = []

type WorkingTree = { added: number; removed: number } | null

function useWorkingTreeStat(cwd: string | null, refreshKey: number): WorkingTree {
  const [stat, setStat] = useState<WorkingTree>(null)
  useEffect(() => {
    if (!cwd) return
    let live = true
    window.api.git
      .diffStat(cwd)
      .then((read) => live && setStat(read.ok ? { added: read.added, removed: read.removed } : null))
      .catch((err) => {
        log.warn('reading the diff stat failed', err)
        if (live) setStat(null)
      })
    return () => {
      live = false
    }
  }, [cwd, refreshKey])
  return cwd ? stat : null
}

function fileName(relPath: string): { dir: string; base: string } {
  const cut = relPath.lastIndexOf('/')
  return cut < 0 ? { dir: '', base: relPath } : { dir: relPath.slice(0, cut + 1), base: relPath.slice(cut + 1) }
}

export function ContextDiffTab({ sessionId }: { sessionId: string | null }) {
  const messages = useAgentStore((s) => s.sessions.find((x) => x.id === sessionId)?.messages ?? NO_MESSAGES)
  const cwd = useAgentStore((s) => {
    const session = s.sessions.find((x) => x.id === sessionId)
    return session?.worktreePath ?? session?.projectPath ?? null
  })
  const rows = useMemo(() => chatFileDiffRows(messages), [messages])
  const [selected, setSelected] = useState<string | null>(null)
  const current = rows.find((r) => r.messageId === selected) ?? rows[0]
  const tree = useWorkingTreeStat(cwd, rows.length)
  const chatTotals = diffTotals(rows)

  if (!sessionId) {
    return <p className="m-0 p-[16px] text-[12px] text-[var(--text-muted)]">Select a chat to see its changes.</p>
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col text-[12px]">
      <div className="flex h-[32px] shrink-0 items-center gap-[8px] border-b border-[var(--border)] px-[12px] text-[var(--text-muted)]">
        <span>
          {rows.length} {rows.length === 1 ? 'file' : 'files'} changed in this chat
        </span>
        <span className="ml-auto tabular-nums" title="Uncommitted changes in the working tree">
          {tree ? (
            <>
              Working tree <span className="text-[var(--text-success)]">+{tree.added}</span>{' '}
              <span className="text-[var(--text-error)]">-{tree.removed}</span>
            </>
          ) : (
            <>
              <span className="text-[var(--text-success)]">+{chatTotals.added}</span>{' '}
              <span className="text-[var(--text-error)]">-{chatTotals.removed}</span>
            </>
          )}
        </span>
      </div>
      {rows.length === 0 ? (
        <p className="m-0 p-[16px] text-[var(--text-muted)]">
          No file changes in this chat yet. Edits an agent makes show here with a revert for each hunk.
        </p>
      ) : (
        <>
          <ul
            aria-label="Changed files"
            className="m-0 max-h-[40%] shrink-0 list-none overflow-y-auto border-b border-[var(--border)] p-[4px]"
          >
            {rows.map((row) => {
              const { dir, base } = fileName(row.fileDiff.relPath)
              const on = row === current
              return (
                <li key={row.messageId}>
                  <button
                    type="button"
                    aria-current={on || undefined}
                    onClick={() => setSelected(row.messageId)}
                    className={cn(
                      'flex w-full cursor-pointer items-center gap-[8px] rounded-[5px] border-0 bg-transparent px-[8px] py-[4px] text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-tertiary)]',
                      on && 'bg-[var(--bg-tertiary)] text-[var(--text-primary)]',
                    )}
                  >
                    <span className="min-w-0 flex-1 truncate [font-family:var(--font-mono)]">
                      <span className="text-[var(--text-muted)]">{dir}</span>
                      {base}
                    </span>
                    {row.fileDiff.status !== 'pending' && (
                      <span className="text-[11px] text-[var(--text-muted)]">{row.fileDiff.status}</span>
                    )}
                    <span className="shrink-0 tabular-nums">
                      <span className="text-[var(--text-success)]">+{row.added}</span>{' '}
                      <span className="text-[var(--text-error)]">-{row.removed}</span>
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
          {current && (
            <div className="min-h-0 flex-1 overflow-y-auto p-[8px]">
              <FileDiffCard
                key={current.messageId}
                fileDiff={current.fileDiff}
                onResolve={(status, content) => resolveFileDiff(sessionId, current.messageId, status, content)}
              />
            </div>
          )}
        </>
      )}
    </div>
  )
}
