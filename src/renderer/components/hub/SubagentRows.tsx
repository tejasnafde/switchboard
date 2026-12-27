/**
 * Rows for the work a chat handed off, in the Context Panel's Hub tab: chats
 * started with start_chat, and Claude subagents and background tasks, nested
 * under what started them. A hub child has its own row with its controls
 * (`HubChildrenList`), and its subagents nest under it through these rows.
 * Read-only. Nodes come from the backend (`provider:subagent-tree`), so every
 * client shows the same tree.
 */
import { useEffect, useState } from 'react'
import {
  formatSubagentRunningTime,
  subagentKindWord,
  subagentRunningMs,
  type SubagentNodeStatus,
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

/** How long a node has run, ticking, or how long it ran. Nothing for one that sits idle: its age is not work. */
export function RunningTime({ node }: { node: SubagentTreeNode }) {
  const now = useNow(node.status === 'running')
  const ms = node.status === 'running' || node.endedAt !== null ? subagentRunningMs(node, now) : null
  if (ms === null) return null
  return (
    <span
      className="shrink-0 text-[var(--text-muted)] tabular-nums"
      title={node.endedAt === null ? 'Running time' : 'Ran for'}
    >
      {formatSubagentRunningTime(ms)}
    </span>
  )
}

function NodeRow({ node, fromId, depth }: { node: SubagentTreeNode; fromId: string; depth: number }) {
  const chat = node.chat
  // A task opens the chat it runs in; the tree's own chat is already open.
  const canOpen =
    chat !== null && !(node.kind === 'claude_task' && (chat.id === fromId || chat.familyIds.includes(fromId)))
  return (
    <li data-testid="subagent-node" data-kind={node.kind} data-status={node.status}>
      <div
        className="flex min-w-0 items-center gap-[8px] border-t border-[var(--border)] py-[6px] pr-3"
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
        <RunningTime node={node} />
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
      <SubagentRows nodes={node.children} chatId={fromId} depth={depth + 1} />
    </li>
  )
}

/** "24 tasks · 2 running · 1 failed": what a closed fold still has to say. */
export function taskFoldText(tasks: readonly SubagentTreeNode[]): string {
  const count = (status: SubagentNodeStatus) => tasks.filter((n) => n.status === status).length
  const parts = [
    `${tasks.length} ${tasks.length === 1 ? 'task' : 'tasks'}`,
    ...(['running', 'waiting', 'failed'] as const).flatMap((s) => (count(s) > 0 ? `${count(s)} ${s}` : [])),
  ]
  return parts.join(' · ')
}

/** A chat's subagents and background tasks, closed until asked for: one agent can run a hundred. */
function TaskFold({ tasks, chatId, depth }: { tasks: readonly SubagentTreeNode[]; chatId: string; depth: number }) {
  const [open, setOpen] = useState(false)
  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full cursor-pointer items-center gap-[6px] border-0 border-t border-solid border-[var(--border)] bg-transparent py-[6px] pr-3 text-left [font:inherit] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
        style={{ paddingLeft: 12 + depth * 16 }}
      >
        <svg
          aria-hidden
          width="10"
          height="10"
          viewBox="0 0 10 10"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          className={`shrink-0 ${open ? 'rotate-90' : ''}`}
        >
          <path d="M3.5 1.5 7 5 3.5 8.5" />
        </svg>
        {taskFoldText(tasks)}
      </button>
      {open && (
        <ul className="m-0 list-none p-0">
          {tasks.map((n) => (
            <NodeRow key={n.id} node={n} fromId={chatId} depth={depth} />
          ))}
        </ul>
      )}
    </li>
  )
}

export function SubagentRows({
  nodes,
  chatId,
  depth = 0,
}: {
  nodes: readonly SubagentTreeNode[]
  chatId: string
  depth?: number
}) {
  if (nodes.length === 0) return null
  const tasks = nodes.filter((n) => n.kind === 'claude_task')
  return (
    <ul className="m-0 list-none p-0 text-[12px] text-[var(--text-secondary)]">
      {nodes
        .filter((n) => n.kind !== 'claude_task')
        .map((n) => (
          <NodeRow key={n.id} node={n} fromId={chatId} depth={depth} />
        ))}
      {tasks.length > 0 && <TaskFold key={chatId} tasks={tasks} chatId={chatId} depth={depth} />}
    </ul>
  )
}
