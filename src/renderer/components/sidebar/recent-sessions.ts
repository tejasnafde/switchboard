import type { AgentStatus, ChatMessage, Project, SessionSummary } from '@shared/types'
import type { PendingBlockingEvent } from '@shared/pending-requests'
import { sessionPreviewLine } from '@shared/turn-preview'
import { isWoke, wokeLine } from '@shared/chat-snooze'
import { isHubChild } from '@shared/hub'
import { limitListing, limitWaitingHint, type LimitMark } from '@shared/limit-resume'

export interface RecentLiveSession {
  id: string
  machineId?: string
  status: AgentStatus
  messages: ChatMessage[]
  unreadCount?: number
  /** The backend's open cards for the thread - see `AgentSession.pendingRequests`. */
  pendingRequests?: readonly PendingBlockingEvent[]
  /** The chat's usage limit as the list shows it (`limitListing`). */
  limit?: LimitMark
}

export type RecentSessionStatus = 'approval' | 'input' | 'plan' | 'failed' | 'waiting' | 'working' | 'done'

const STATUS_PRIORITY: Record<RecentSessionStatus, number> = {
  approval: 6,
  input: 5,
  plan: 4,
  failed: 3,
  working: 2,
  waiting: 2,
  done: 1,
}

export function recentSessionStatus(
  session: SessionSummary,
  live: RecentLiveSession | undefined,
): RecentSessionStatus | undefined {
  if (session.worktreeRecovery?.cleanupDisposition === 'retained') return 'failed'
  const pending = live?.pendingRequests ?? []
  if (pending.some((event) => event.type === 'request.opened')) return 'approval'
  if (pending.some((event) => event.type === 'question.asked')) return 'input'
  if (pending.some((event) => event.type === 'plan.proposed')) return 'plan'
  // A usage limit: armed means it waits for the reset; one already seen leaves Needs you.
  const listing = limitListing(live?.limit)
  if (listing === 'waiting' && live?.status !== 'running' && live?.status !== 'thinking') return 'waiting'
  if (live?.status === 'error' && listing !== 'quiet') return 'failed'
  if (live?.status === 'running' || live?.status === 'thinking') return 'working'
  if ((live?.unreadCount ?? 0) > 0) return 'done'
  return undefined
}

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })

/**
 * Line 2 of a Recents row. A state that waits on the user says what it waits
 * for; otherwise the agent's own status line, or the project it belongs to.
 */
function recentStatusLine(
  session: SessionSummary,
  status: RecentSessionStatus | undefined,
  live: RecentLiveSession | undefined,
  previewLine: string | undefined,
  projectName: string,
): string {
  const pending = live?.pendingRequests ?? []
  switch (status) {
    case 'approval': {
      const request = pending.find((event) => event.type === 'request.opened')
      return `Waiting on your approval: ${request?.type === 'request.opened' ? request.toolName : 'tool call'}`
    }
    case 'input': {
      const question = pending.find((event) => event.type === 'question.asked')
      const text = question?.type === 'question.asked' ? question.questions[0]?.question : undefined
      return text ? `Question: ${text}` : 'Waiting on your answer'
    }
    case 'plan':
      return 'Plan ready for your review'
    case 'waiting':
      return `Usage limit, ${limitWaitingHint(live?.limit, clock) ?? 'waiting for the reset'}`
    case 'failed':
      return session.worktreeRecovery?.cleanupDisposition === 'retained'
        ? 'Worktree recovery needs you'
        : 'Stopped with an error'
    default:
      return previewLine ?? projectName
  }
}

/** Line 2 of a woken row: why it woke. A row that needs the user keeps its own line. */
function wokeStatusLine(session: SessionSummary, status: RecentSessionStatus | undefined): string | null {
  if (!isWoke({ snoozedAt: session.snoozedAt ?? null, wokeAt: session.wokeAt ?? null })) return null
  if (status === 'approval' || status === 'input' || status === 'plan' || status === 'failed') return null
  return wokeLine(session.wokeReason ?? null, session.wokePrSummary)
}

/**
 * What a Recents row renders from a live session, as one string. The sidebar
 * re-derives only when this changes, so it must carry every field line 2 can
 * show: a re-sent card with a new tool or question must repaint the row.
 */
export function recentLiveSignal(sessions: readonly RecentLiveSession[]): string {
  return sessions
    .map((session) => {
      const pending = (session.pendingRequests ?? [])
        .map((event) => {
          switch (event.type) {
            case 'request.opened':
              return `${event.type}:${event.requestId}:${event.toolName}`
            case 'question.asked':
              return `${event.type}:${event.requestId}:${event.questions[0]?.question ?? ''}`
            case 'plan.proposed':
              return `${event.type}:${event.planId}`
          }
        })
        .join(',')
      // Message count and newest id change when history hydrates or a message
      // lands (line 2's preview), not on every streamed token.
      const newest = session.messages[session.messages.length - 1]?.id ?? ''
      const limit = session.limit
        ? `${limitListing(session.limit)}:${limitWaitingHint(session.limit, String) ?? ''}`
        : ''
      return `${session.machineId ?? 'local'}:${session.id}:${session.status}:${pending}:${session.unreadCount ?? 0}:${session.messages.length}:${newest}:${limit}`
    })
    .join('|')
}

export interface RecentSessionItem {
  session: SessionSummary
  projectPath: string
  projectName: string
  machineId: string
  status?: RecentSessionStatus
  /**
   * Preview of the session's current turn (the agent's own `<agent_digest>`
   * status line when reported, else a raw truncated preview): live from
   * loaded messages, else the backend's stored `session.statusLine`.
   * Undefined when neither exists.
   */
  previewLine?: string
  /** Line 2 of the row - see `recentStatusLine`. */
  statusLine: string
}

const WAITS_ON_USER: ReadonlySet<RecentSessionStatus> = new Set(['approval', 'input', 'plan'])

export function deriveRecentSessions(_input: {
  localProjects: Project[]
  remoteProjects: Record<string, Project[]>
  liveSessions: RecentLiveSession[]
}): RecentSessionItem[] {
  const liveById = new Map(
    _input.liveSessions.map((session) => [`${session.machineId ?? 'local'}\0${session.id}`, session]),
  )
  const projectSets = [
    { machineId: 'local', projects: _input.localProjects },
    ...Object.entries(_input.remoteProjects).map(([machineId, projects]) => ({ machineId, projects })),
  ]
  const seen = new Set<string>()
  return projectSets
    .flatMap(({ machineId, projects }) =>
      projects.flatMap((project) =>
        project.sessions.map((session) => {
          const key = `${machineId}\0${session.id}`
          if (seen.has(key)) return null
          const live = liveById.get(key)
          const status = recentSessionStatus(session, live)
          // An open child is reached through its parent, unless it waits on the user.
          if (isHubChild(session) && !(status && WAITS_ON_USER.has(status))) return null
          seen.add(key)
          const previewLine = (live && sessionPreviewLine(live.messages)) || session.statusLine || undefined
          return {
            session,
            projectPath: project.path,
            projectName: project.name,
            machineId,
            status,
            previewLine,
            statusLine:
              wokeStatusLine(session, status) ?? recentStatusLine(session, status, live, previewLine, project.name),
            priority: status ? STATUS_PRIORITY[status] : 0,
          }
        }),
      ),
    )
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .sort((a, b) => b.priority - a.priority || b.session.startedAt - a.session.startedAt)
    .map(({ priority: _priority, ...item }) => item)
}
