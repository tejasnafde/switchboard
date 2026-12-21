/**
 * A chat's subagent tree, as the Context Panel's Agents tab shows it: one row
 * per hub child, chat started with start_chat, and Claude subagent or
 * background task, nested under what started it. Each row has its status, its
 * running time and Open (the chat it is, or runs in). Read-only; Stop for a
 * child stays in the Hub tab. Nodes come from the backend
 * (`provider:subagent-tree`), so every client shows the same tree.
 */
import { useEffect, useState } from 'react'
import {
  formatSubagentRunningTime,
  runningSubagentCount,
  subagentKindWord,
  subagentRunningMs,
  type SubagentNodeStatus,
  type SubagentTree,
  type SubagentTreeNode,
} from '@shared/subagent-tree'
import { openReviewChat } from '../reviews/review-to-chat'
import { useAgentStore } from '../../stores/agent-store'

const DOT: Record<SubagentNodeStatus, string> = {
  running: 'working',
  waiting: 'needs-you',
  failed: 'needs-you',
  done: 'finished',
  idle: 'idle',
  stopped: 'idle',
}

const linkClass =
  'cursor-pointer border-0 bg-transparent p-0 [font:inherit] text-[var(--accent)] hover:underline focus-visible:underline'

/** Ticks once a second while something runs, so the running times move. */
function useNow(live: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!live) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [live])
  return now
}

function machineOf(chatId: string, fromId: string): string {
  const sessions = useAgentStore.getState().sessions
  return sessions.find((s) => s.id === chatId)?.machineId ?? sessions.find((s) => s.id === fromId)?.machineId ?? 'local'
}

function NodeRow({ node, now, fromId, depth }: { node: SubagentTreeNode; now: number; fromId: string; depth: number }) {
  const ms = subagentRunningMs(node, now)
  const chat = node.chat
  // A task opens the chat it runs in; the tree's own chat is already open.
  const canOpen =
    chat !== null && !(node.kind === 'claude_task' && (chat.id === fromId || chat.familyIds.includes(fromId)))
  return (
    <li data-testid="subagent-node" data-kind={node.kind} data-status={node.status}>
      <div
        className="flex min-w-0 items-center gap-[8px] border-b border-[var(--border)] py-[6px] pr-3"
        style={{ paddingLeft: 12 + depth * 16 }}
      >
        <span className="sidebar-recent-dot shrink-0" data-dot={DOT[node.status]} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span title={node.title} className="truncate text-[var(--text-primary)]">
            {node.title}
          </span>
          <span className="truncate text-[var(--text-muted)]">
            {subagentKindWord(node.kind)} · {node.label}
          </span>
        </span>
        {ms !== null && (
          <span
            className="shrink-0 text-[var(--text-muted)] tabular-nums"
            title={node.endedAt === null ? 'Running time' : 'Ran for'}
          >
            {formatSubagentRunningTime(ms)}
          </span>
        )}
        {canOpen && (
          <button
            type="button"
            className={`${linkClass} shrink-0`}
            onClick={() => void openReviewChat(chat, machineOf(chat.id, fromId))}
          >
            Open
          </button>
        )}
      </div>
      {node.children.length > 0 && (
        <ul className="m-0 list-none p-0">
          {node.children.map((c) => (
            <NodeRow key={c.id} node={c} now={now} fromId={fromId} depth={depth + 1} />
          ))}
        </ul>
      )}
    </li>
  )
}

export function SubagentTreePanel({ tree, chatId }: { tree: SubagentTree; chatId: string }) {
  const running = runningSubagentCount(tree.nodes)
  const now = useNow(running > 0)
  return (
    <section aria-label="Subagents" data-testid="subagent-tree" className="text-[12px] text-[var(--text-secondary)]">
      <div className="border-b border-[var(--border)] px-3 py-[6px]">{running} running</div>
      <ul className="m-0 list-none p-0">
        {tree.nodes.map((n) => (
          <NodeRow key={n.id} node={n} now={now} fromId={chatId} depth={0} />
        ))}
      </ul>
    </section>
  )
}
