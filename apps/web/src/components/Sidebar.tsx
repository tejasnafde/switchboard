import { useMemo, useState } from 'react'
import {
  groupAnchoredProjects,
  type AnchoredMachineInput,
  type AnchoredProjectMemberInput,
} from '@shared/project-anchor'
import { useWebStore, type MachineState } from '../lib/fleet'
import { webAnalytics } from '../lib/analytics'

function rttDotColor(rttMs: number | null): string {
  if (rttMs === null) return 'bg-[var(--success)]'
  if (rttMs < 120) return 'bg-[var(--success)]'
  if (rttMs < 350) return 'bg-[var(--warning)]'
  return 'bg-[var(--error)]'
}

function formatLastSeen(ms: number): string {
  const diffMin = Math.max(0, Math.floor((Date.now() - ms) / 60_000))
  if (diffMin < 1) return 'just now'
  if (diffMin < 60) return `${diffMin}m ago`
  const hours = Math.floor(diffMin / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

function MachineRow({ machine }: { machine: MachineState }) {
  const retryMachine = useWebStore((s) => s.retryMachine)
  return (
    <div className="rounded-[8px] border border-[var(--border)] bg-[var(--bg-secondary)] px-2.5 py-2 text-[12px]">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          {machine.status === 'connected' && (
            <span className={`size-2 shrink-0 rounded-full ${rttDotColor(machine.rttMs)}`} />
          )}
          {machine.status === 'asleep' && (
            <span aria-label="Asleep" className="text-[11px] text-[var(--text-muted)]">
              &#9790;
            </span>
          )}
          <span className="truncate font-[500] text-[var(--text-primary)]">{machine.meta.label}</span>
        </div>
        {machine.status === 'connected' && (
          <span className="shrink-0 text-[10.5px] text-[var(--text-muted)]">
            {machine.rttMs !== null ? `${machine.rttMs} ms` : 'Online'}
          </span>
        )}
        {machine.status === 'connecting' && (
          <span className="shrink-0 text-[10.5px] text-[var(--text-muted)]">Connecting...</span>
        )}
        {machine.status === 'asleep' && (
          <span className="shrink-0 rounded bg-[var(--bg-hover)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
            Asleep
          </span>
        )}
        {machine.status === 'offline' && (
          <button
            type="button"
            onClick={() => retryMachine(machine.meta.installId)}
            className="shrink-0 rounded border border-[var(--border)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            Retry
          </button>
        )}
        {machine.status === 'approval-pending' && (
          <button
            type="button"
            onClick={() => retryMachine(machine.meta.installId)}
            className="shrink-0 rounded bg-[var(--color-primary-fill)] px-1.5 py-0.5 text-[10.5px] text-white"
          >
            Retry
          </button>
        )}
      </div>

      {machine.status === 'offline' && (
        <div className="mt-1 text-[11px] text-[var(--text-muted)]">
          Offline · last seen {formatLastSeen(machine.meta.lastSeenAt)}
        </div>
      )}

      {machine.status === 'approval-pending' && (
        <div className="mt-1.5 rounded bg-[var(--bg-surface)] px-2 py-1.5 text-[11px] text-[var(--text-secondary)]">
          <div>Approve this browser on {machine.meta.label}:</div>
          {machine.pendingApproval && (
            <div className="mt-0.5 font-mono text-[11.5px] text-[var(--text-primary)]">
              {machine.pendingApproval.fingerprint}
            </div>
          )}
        </div>
      )}

      {machine.status === 'no-route' && (
        <div className="mt-1 text-[11px] text-[var(--text-secondary)]">
          Set up browser access: run Tailscale HTTPS in Settings &gt; Labs &gt; Web Access on this machine.
        </div>
      )}

      {machine.status === 'revoked' && (
        <div className="mt-1 text-[11px] text-[var(--error)]">
          This browser was revoked on {machine.meta.label}. Local cache was cleared.
        </div>
      )}
    </div>
  )
}

export function Sidebar({ onOpenLinkDialog }: { onOpenLinkDialog: () => void }) {
  const user = useWebStore((s) => s.user)
  const machines = useWebStore((s) => s.machines)
  const activeView = useWebStore((s) => s.activeView)
  const setActiveView = useWebStore((s) => s.setActiveView)
  const selectedChatKey = useWebStore((s) => s.selectedChatKey)
  const openChat = useWebStore((s) => s.openChat)
  const startNewChat = useWebStore((s) => s.startNewChat)
  const toggleTheme = useWebStore((s) => s.toggleTheme)
  const signOut = useWebStore((s) => s.signOut)
  const clearLocalData = useWebStore((s) => s.clearLocalData)
  const theme = useWebStore((s) => s.theme)
  const [filter, setFilter] = useState('')
  const [shareUsage, setShareUsage] = useState(() => webAnalytics.isEnabled())

  const machineList = Object.values(machines)

  const grouped = useMemo(() => {
    const anchoredMachines: AnchoredMachineInput[] = machineList.map((m) => ({
      machineId: m.meta.installId,
      machineLabel: m.meta.label,
      alwaysOn: m.meta.alwaysOn,
      status: m.status === 'connected' ? 'connected' : m.status === 'connecting' ? 'connecting' : 'offline',
    }))
    const members: AnchoredProjectMemberInput[] = []
    for (const m of machineList) {
      for (const p of m.projects) {
        const convs = m.conversations.filter((c) => c.project_path === p.path)
        const latest = convs.reduce((max, c) => Math.max(max, c.updated_at ?? 0), 0)
        members.push({
          machineId: m.meta.installId,
          projectPath: p.path,
          name: p.name,
          latestActivityAt: latest,
          sessionCount: convs.length,
        })
      }
    }
    return groupAnchoredProjects(anchoredMachines, members, [])
  }, [machineList])

  const recentChats = useMemo(() => {
    const needle = filter.trim().toLowerCase()
    const rows: Array<{
      key: string
      machineId: string
      machineLabel: string
      machineAsleep: boolean
      conv: MachineState['conversations'][number]
    }> = []
    for (const m of machineList) {
      for (const c of m.conversations) {
        if (
          needle &&
          !(c.title ?? '').toLowerCase().includes(needle) &&
          !c.project_path.toLowerCase().includes(needle)
        ) {
          continue
        }
        rows.push({
          key: `${m.meta.installId}:${c.id}`,
          machineId: m.meta.installId,
          machineLabel: m.meta.label,
          machineAsleep: m.status === 'asleep',
          conv: c,
        })
      }
    }
    return rows.sort((a, b) => (b.conv.updated_at ?? 0) - (a.conv.updated_at ?? 0)).slice(0, 30)
  }, [machineList, filter])

  return (
    <aside className="flex h-full w-[300px] shrink-0 flex-col border-r border-[var(--border)] bg-[var(--bg-secondary)] max-md:w-full">
      <div className="flex items-center justify-between border-b border-[var(--border)] px-3.5 py-2.5">
        <div>
          <div className="text-[13px] font-[600] text-[var(--text-primary)]">Switchboard</div>
          {user && <div className="text-[11px] text-[var(--text-muted)]">{user.email}</div>}
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={toggleTheme}
            title="Toggle theme"
            className="rounded border border-[var(--border)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            {theme === 'dark' ? 'Light' : 'Dark'}
          </button>
          <button
            type="button"
            onClick={onOpenLinkDialog}
            className="rounded bg-[var(--color-primary-fill)] px-2 py-1 text-[11px] font-[500] text-white"
          >
            + Link
          </button>
        </div>
      </div>

      <div className="flex border-b border-[var(--border)] px-2 py-1.5 text-[12px]">
        <button
          type="button"
          onClick={() => setActiveView('chats')}
          className={`flex-1 rounded py-1 font-[500] ${
            activeView === 'chats'
              ? 'bg-[var(--bg-hover)] text-[var(--text-primary)]'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
          }`}
        >
          Chats
        </button>
        <button
          type="button"
          onClick={() => setActiveView('reviews')}
          className={`flex-1 rounded py-1 font-[500] ${
            activeView === 'reviews'
              ? 'bg-[var(--bg-hover)] text-[var(--text-primary)]'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
          }`}
        >
          Reviews
        </button>
      </div>

      <div className="border-b border-[var(--border)] px-3 py-2">
        <input
          type="search"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter projects and chats..."
          className="w-full rounded-[6px] border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)]"
        />
      </div>

      <div className="flex-1 overflow-y-auto px-3 py-2.5">
        <div className="mb-3">
          <div className="mb-1.5 text-[10.5px] font-[600] uppercase tracking-wider text-[var(--text-muted)]">
            Machines ({machineList.length})
          </div>
          {machineList.length === 0 ? (
            <div className="rounded-[8px] border border-[var(--border)] bg-[var(--bg-surface)] p-2.5 text-[12px] text-[var(--text-secondary)]">
              No machines linked yet. Click + Link and enter the 5-minute code from Switchboard Settings &gt; Labs &gt;
              Web Access.
            </div>
          ) : (
            <div className="flex flex-col gap-1.5">
              {machineList.map((m) => (
                <MachineRow key={m.meta.installId} machine={m} />
              ))}
            </div>
          )}
        </div>

        <div className="mb-3">
          <div className="mb-1.5 text-[10.5px] font-[600] uppercase tracking-wider text-[var(--text-muted)]">
            Projects ({grouped.groups.length})
          </div>
          <div className="flex flex-col gap-1">
            {grouped.groups
              .filter((g) => !filter.trim() || g.displayName.toLowerCase().includes(filter.trim().toLowerCase()))
              .map((group) => {
                const targetMember = group.members.find((m) => m.status === 'connected') ?? group.members[0]
                return (
                  <div
                    key={group.anchorKey}
                    className="flex items-center justify-between gap-2 rounded-[6px] px-2 py-1.5 text-[12.5px] hover:bg-[var(--bg-hover)]"
                  >
                    <div className="min-w-0">
                      <div className="truncate font-[500] text-[var(--text-primary)]">{group.displayName}</div>
                      <div className="truncate text-[10.5px] text-[var(--text-muted)]">
                        {group.members.map((m) => m.machineLabel).join(' · ')}
                      </div>
                    </div>
                    {targetMember && targetMember.status === 'connected' && (
                      <button
                        type="button"
                        onClick={() => void startNewChat(targetMember.machineId, targetMember.projectPath)}
                        className="shrink-0 rounded border border-[var(--border)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-surface)]"
                      >
                        New
                      </button>
                    )}
                  </div>
                )
              })}
          </div>
        </div>

        <div>
          <div className="mb-1.5 text-[10.5px] font-[600] uppercase tracking-wider text-[var(--text-muted)]">
            Recent chats
          </div>
          <div className="flex flex-col gap-1">
            {recentChats.map((row) => {
              const active = selectedChatKey === row.key && activeView === 'chats'
              return (
                <button
                  key={row.key}
                  type="button"
                  onClick={() => void openChat(row.machineId, row.conv)}
                  className={`w-full rounded-[6px] px-2.5 py-2 text-left ${
                    active ? 'bg-[var(--accent-subtle)]' : 'hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  <div className="truncate text-[12.5px] font-[500] text-[var(--text-primary)]">
                    {row.conv.title || 'Untitled chat'}
                  </div>
                  <div className="mt-0.5 flex items-center gap-1.5 text-[10.5px] text-[var(--text-muted)]">
                    <span className="rounded bg-[var(--bg-surface)] px-1 py-0.5">{row.machineLabel}</span>
                    {row.machineAsleep && <span>Asleep</span>}
                    {row.conv.updated_at ? <span>{formatLastSeen(row.conv.updated_at)}</span> : null}
                  </div>
                </button>
              )
            })}
          </div>
        </div>
      </div>

      <label className="flex cursor-pointer items-start gap-2 border-t border-[var(--border)] px-3 py-2 text-[11.5px]">
        <input
          type="checkbox"
          checked={shareUsage}
          onChange={(e) => {
            webAnalytics.setEnabled(e.target.checked)
            setShareUsage(e.target.checked)
          }}
          className="mt-0.5 size-3.5 accent-[var(--color-primary-fill)]"
        />
        <span>
          <span className="block font-[500] text-[var(--text-primary)]">Share anonymous usage counts</span>
          <span className="mt-0.5 block text-[10.5px] text-[var(--text-muted)]">
            Counts of visits, sign-ins, pairings and linked machines, with a random browser ID.
          </span>
        </span>
      </label>

      <div className="flex items-center justify-between border-t border-[var(--border)] px-3 py-2 text-[11px]">
        <button
          type="button"
          onClick={() => void clearLocalData()}
          className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
        >
          Clear local data
        </button>
        <button
          type="button"
          onClick={() => void signOut()}
          className="text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
        >
          Sign out
        </button>
      </div>
    </aside>
  )
}
