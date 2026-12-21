import type { SessionSummary } from '@shared/types'
import { useAgentStore } from '../stores/agent-store'
import { AgentMark } from './ui/agent-mark'

export interface RecentChatEntry {
  id: string
  session: SessionSummary
  projectPath: string
  machineId: string
}

/**
 * The list shown while Ctrl is held after Ctrl+Tab. It never takes focus:
 * the keys stay with the window listener, and releasing Ctrl opens the
 * selected row.
 */
export function ChatSwitcher({ entries, index }: { entries: readonly RecentChatEntry[]; index: number }) {
  const sessions = useAgentStore((s) => s.sessions)
  return (
    <div
      role="listbox"
      aria-label="Recent chats"
      className="pointer-events-none fixed inset-x-0 top-[18vh] z-[1000] mx-auto w-[min(420px,90vw)] overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--bg-secondary)] py-[4px] shadow-[0_16px_48px_rgba(0,0,0,0.3)]"
    >
      {entries.map((entry, i) => {
        const title = sessions.find((s) => s.id === entry.id)?.title || entry.session.title || 'Untitled chat'
        const project = entry.projectPath.split(/[\\/]/).filter(Boolean).pop() ?? ''
        return (
          <div
            key={entry.id}
            role="option"
            aria-selected={i === index}
            className={`flex items-center gap-[10px] px-[12px] py-[6px] text-[13px] ${
              i === index ? 'bg-[var(--bg-hover)] text-[var(--text-primary)]' : 'text-[var(--text-secondary)]'
            }`}
          >
            <AgentMark agent={entry.session.agentType ?? entry.session.source} size={14} />
            <span className="min-w-0 flex-1 truncate font-[500]">{title}</span>
            <span className="shrink-0 text-[11.5px] text-[var(--text-muted)]">{project}</span>
          </div>
        )
      })}
    </div>
  )
}
