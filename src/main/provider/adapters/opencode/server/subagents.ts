/** Subagents run as sessions of their own. Puts their work under the call that started them. */
import type { SubagentTask } from '@shared/subagent-tree'
import type { RuntimeEvent } from '../../../types'
import type { OpencodeEvent } from './event-stream'

/** What the clients call a tool whose call holds a subagent's steps. */
export const SUBAGENT_TOOL_NAME = 'Task'
/** Ended ones kept, so a long chat's list stays short. */
const ENDED_KEPT = 50

interface Job {
  kind: string
  id: string
  sessionID: string
  status: string
  title?: string
  agent?: string
  time: { started: number; completed?: number }
}

const STATUS: Record<string, SubagentTask['status']> = { running: 'running', completed: 'done', failed: 'failed' }

export class OpencodeSubagents {
  /** The call that started each session. */
  private readonly calls = new Map<string, string>()
  private readonly tasks = new Map<string, SubagentTask>()

  constructor(
    private readonly threadId: string,
    private readonly sessionId: string,
  ) {}

  /** The call a session belongs to; undefined for the chat's own. */
  callOf(sessionId: string | undefined): string | undefined {
    return sessionId === undefined ? undefined : this.calls.get(sessionId)
  }

  map(event: OpencodeEvent): RuntimeEvent[] {
    if (event.type === 'session.tool.progress') {
      const child = (event.data.metadata as { sessionID?: unknown } | undefined)?.sessionID
      if (typeof child === 'string') this.calls.set(child, String(event.data.id))
      return []
    }
    return event.type === 'experimental.job.updated' ? this.update(event.data.info as Job) : []
  }

  update(job: Job): RuntimeEvent[] {
    if (job.kind !== 'subagent') return []
    const { threadId } = this
    const known = this.tasks.get(job.id)
    const status = STATUS[job.status] ?? 'stopped'
    const endedAt = status === 'running' ? undefined : (job.time.completed ?? Date.now())
    if (known?.status === status && known.endedAt === endedAt) return []
    const toolUseId = this.calls.get(job.id)
    this.tasks.set(job.id, {
      taskId: job.id,
      description: job.title ?? '',
      taskType: 'local_agent',
      ...(job.agent ? { subagentType: job.agent } : {}),
      ...(job.sessionID !== this.sessionId ? { parentTaskId: job.sessionID } : {}),
      ...(toolUseId ? { toolUseId } : {}),
      status,
      background: true,
      startedAt: job.time.started,
      ...(endedAt !== undefined ? { endedAt } : {}),
    })
    const list = this.publish()
    if (endedAt === undefined) return [list]
    return [
      list,
      {
        type: 'task.notification',
        threadId,
        messageId: `opencode_task_${job.id}_${endedAt}`,
        taskId: job.id,
        status: status === 'done' ? 'completed' : status,
        summary: job.title ?? '',
        ...(toolUseId ? { toolUseId } : {}),
        at: endedAt,
      },
    ]
  }

  /** The server went away with all of them. */
  stopAll(): RuntimeEvent[] {
    const running = [...this.tasks.values()].filter((task) => task.status === 'running')
    for (const task of running) Object.assign(task, { status: 'stopped', endedAt: Date.now() })
    return running.length > 0 ? [this.publish()] : []
  }

  private publish(): RuntimeEvent {
    const ended = [...this.tasks.values()].filter((task) => task.status !== 'running')
    for (const task of ended.slice(0, -ENDED_KEPT)) this.tasks.delete(task.taskId)
    return { type: 'subagent.tasks', threadId: this.threadId, tasks: [...this.tasks.values()] }
  }
}
