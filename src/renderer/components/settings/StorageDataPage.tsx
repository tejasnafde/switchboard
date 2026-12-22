import { useState, type ComponentType, type ReactNode } from 'react'
import { ArchivedPanel } from './ArchivedPanel'
import { DatabasePanel } from './DatabasePanel'
import { StoragePanel } from './StoragePanel'
import { WorktreesPanel, useWorktreeInventory } from './WorktreesPanel'
import { inventorySummary } from './worktree-list'
import { SETTING_ROW, type SettingRowDef } from './settings-rows'
import { Button } from '../ui/button'

type Anchor = ComponentType<{ def: SettingRowDef; children: ReactNode }>

const sectionTitleClass = 'mb-2 text-[11px] font-[500] leading-4 text-[var(--text-muted)]'

/**
 * Settings > Storage & data: disk space, what chats keep, archived chats and
 * worktree cleanup on one page. "Review" swaps the page for the worktree
 * manager, with a link back, as its own screen rather than a dialog on top.
 */
export function StorageDataPage({
  Anchor,
  onOpenProjects,
  keepDiffs,
}: {
  Anchor: Anchor
  onOpenProjects?: () => void
  /** The Keep file diffs card, a Settings row the page renders. */
  keepDiffs: ReactNode
}) {
  const [reviewing, setReviewing] = useState(false)
  const worktrees = useWorktreeInventory()

  if (reviewing) {
    return (
      <>
        <button
          type="button"
          onClick={() => setReviewing(false)}
          className="mb-1 cursor-pointer border-0 bg-transparent p-0 text-[12.5px] text-[var(--accent)] outline-none hover:underline focus-visible:underline"
        >
          ‹ Storage &amp; data
        </button>
        <h3 className="mb-1 text-[15px] font-[600]">Worktree cleanup</h3>
        <p className="mb-[18px] text-[12.5px] text-[var(--text-secondary)]">
          A worktree with uncommitted changes, ignored local files or unpushed commits is never removed in a batch.
        </p>
        <WorktreesPanel state={worktrees} onManageProtection={onOpenProjects} />
      </>
    )
  }

  return (
    <>
      <section className="mb-[18px]">
        <h3 className={sectionTitleClass}>{SETTING_ROW.storageUsage.section}</h3>
        <Anchor def={SETTING_ROW.storageUsage}>
          <StoragePanel />
        </Anchor>
      </section>
      <section className="mb-[18px]">
        <h3 className={sectionTitleClass}>{SETTING_ROW.database.section}</h3>
        <Anchor def={SETTING_ROW.database}>
          <DatabasePanel />
        </Anchor>
      </section>
      {keepDiffs}
      <section className="mb-[18px]">
        <h3 className={sectionTitleClass}>{SETTING_ROW.archived.section}</h3>
        <Anchor def={SETTING_ROW.archived}>
          <ArchivedPanel />
        </Anchor>
      </section>
      <section className="mb-[18px]">
        <h3 className={sectionTitleClass}>{SETTING_ROW.worktrees.section}</h3>
        <Anchor def={SETTING_ROW.worktrees}>
          <div className="flex items-center gap-4 rounded-[10px] border border-[var(--border)] bg-[var(--bg-surface)] px-[14px] py-3">
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-[500]">{SETTING_ROW.worktrees.label}</div>
              <div className="mt-0.5 text-[12px] text-[var(--text-secondary)]">
                {worktrees.inventory
                  ? inventorySummary(worktrees.inventory.rows)
                  : (worktrees.error ??
                    (worktrees.loading ? 'Reading worktrees...' : SETTING_ROW.worktrees.description))}
              </div>
            </div>
            <Button variant="outline" size="sm" onClick={() => setReviewing(true)}>
              Review
            </Button>
          </div>
        </Anchor>
      </section>
    </>
  )
}
