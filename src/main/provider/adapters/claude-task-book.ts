/**
 * A Claude session's subagents and background tasks, read from the SDK's
 * `task_started`, `task_progress`, `task_updated`, `task_notification` and
 * `background_tasks_changed` system messages. The adapter publishes the list
 * as `subagent.tasks` whenever it changes; the registry keeps the last list
 * per thread for the subagent tree (`shared/subagent-tree.ts`).
 *
 * Ambient tasks (live-update watchers) and `skip_transcript` tasks are not
 * activity and never enter the list. A live-update watcher can still wake the
 * agent, so `hasWatcher` reports one for the idle check (`provider/idle-agents.ts`);
 * `skip_transcript` housekeeping holds nothing. The SDK's background level is per CLI
 * process, so a process end (`processEnded`) marks every task still running
 * as stopped.
 */
import type { SubagentTask } from '@shared/subagent-tree'

/** Ended tasks kept per session, newest first, so a long chat does not grow the list without bound. */
export const ENDED_TASKS_KEPT = 50

type SysMessage = { subtype?: unknown } & Record<string, unknown>

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined)

function endedStatus(v: unknown): SubagentTask['status'] | null {
  switch (v) {
    case 'completed':
      return 'done'
    case 'failed':
      return 'failed'
    case 'stopped':
    case 'killed':
      return 'stopped'
    default:
      return null
  }
}

export class ClaudeTaskBook {
  private readonly tasks = new Map<string, SubagentTask>()
  private watchers = new Set<string>()
  private readonly housekeeping = new Set<string>()

  /** Reads one SDK system message; true when the list changed. */
  observe(msg: SysMessage, now: number): boolean {
    this.noteWatchers(msg)
    switch (msg.subtype) {
      case 'task_started':
        return this.started(msg, now)
      case 'task_progress':
        return this.progress(msg, now)
      case 'task_updated':
        return this.updated(msg, now)
      case 'task_notification':
        return this.notified(msg, now)
      case 'background_tasks_changed':
        return this.level(msg, now)
      default:
        return false
    }
  }

  list(): SubagentTask[] {
    return [...this.tasks.values()]
  }

  get size(): number {
    return this.tasks.size
  }

  runningIds(): string[] {
    return this.list()
      .filter((t) => t.status === 'running')
      .map((t) => t.taskId)
  }

  /** A live-update watcher runs. */
  get hasWatcher(): boolean {
    return this.watchers.size > 0
  }

  private noteWatchers(msg: SysMessage): void {
    const id = str(msg.task_id)
    if (msg.subtype === 'background_tasks_changed' && Array.isArray(msg.tasks)) {
      const ambient = (msg.tasks as Array<Record<string, unknown>>).filter((t) => t?.ambient === true)
      this.watchers = new Set(ambient.flatMap((t) => str(t.task_id) ?? []).filter((t) => !this.housekeeping.has(t)))
    } else if (id && msg.subtype === 'task_started' && msg.skip_transcript === true) {
      this.housekeeping.add(id)
      this.watchers.delete(id)
    } else if (id && msg.subtype === 'task_started' && msg.ambient === true) this.watchers.add(id)
    else if (id && msg.subtype === 'task_notification') this.watchers.delete(id)
  }

  /** The CLI process ended: nothing of it runs any more. True when a task changed. */
  processEnded(now: number): boolean {
    this.watchers.clear()
    this.housekeeping.clear()
    let changed = false
    for (const t of this.tasks.values()) {
      if (t.status !== 'running') continue
      t.status = 'stopped'
      t.endedAt = now
      changed = true
    }
    if (changed) this.trim()
    return changed
  }

  private started(msg: SysMessage, now: number): boolean {
    const id = str(msg.task_id)
    if (!id || msg.ambient === true || msg.skip_transcript === true) return false
    const known = this.tasks.get(id)
    const task: SubagentTask = {
      taskId: id,
      description: str(msg.description) ?? known?.description ?? '',
      status: 'running',
      background: msg.is_backgrounded === true || known?.background === true,
      startedAt: known?.status === 'running' ? known.startedAt : now,
      ...pick(msg, known),
    }
    this.tasks.set(id, task)
    return true
  }

  private progress(msg: SysMessage, now: number): boolean {
    const id = str(msg.task_id)
    if (!id || this.tasks.has(id)) return false
    // A task this process did not announce (a resumed session): known from here on.
    const usage = msg.usage as { duration_ms?: unknown } | undefined
    const ran = typeof usage?.duration_ms === 'number' ? usage.duration_ms : 0
    this.tasks.set(id, {
      taskId: id,
      description: str(msg.description) ?? '',
      status: 'running',
      background: false,
      startedAt: now - ran,
      ...pick(msg, undefined),
    })
    return true
  }

  private updated(msg: SysMessage, now: number): boolean {
    const id = str(msg.task_id)
    const task = id ? this.tasks.get(id) : undefined
    const patch = msg.patch as Record<string, unknown> | undefined
    if (!task || !patch) return false
    let changed = false
    const ended = endedStatus(patch.status)
    if (ended && task.status !== ended) {
      task.status = ended
      task.endedAt = typeof patch.end_time === 'number' ? patch.end_time : now
      changed = true
    } else if ((patch.status === 'running' || patch.status === 'pending') && task.status !== 'running') {
      task.status = 'running'
      delete task.endedAt
      changed = true
    }
    const description = str(patch.description)
    if (description && description !== task.description) {
      task.description = description
      changed = true
    }
    if (patch.is_backgrounded === true && !task.background) {
      task.background = true
      changed = true
    }
    if (changed && ended) this.trim()
    return changed
  }

  private notified(msg: SysMessage, now: number): boolean {
    const id = str(msg.task_id)
    const status = endedStatus(msg.status)
    if (!id || !status) return false
    const task = this.tasks.get(id)
    if (!task) {
      if (msg.ambient === true || msg.skip_transcript === true) return false
      const ran = typeof msg.duration_ms === 'number' ? msg.duration_ms : 0
      this.tasks.set(id, {
        taskId: id,
        description: str(msg.summary) ?? '',
        status,
        background: true,
        startedAt: now - ran,
        endedAt: now,
        ...pick(msg, undefined),
      })
      this.trim()
      return true
    }
    if (task.status === status && task.endedAt !== undefined) return false
    task.status = status
    task.endedAt ??= now
    this.trim()
    return true
  }

  /** The full set of live background tasks: REPLACE semantics for the background flag. */
  private level(msg: SysMessage, now: number): boolean {
    if (!Array.isArray(msg.tasks)) return false
    let changed = false
    const live = new Set<string>()
    for (const raw of msg.tasks as Array<Record<string, unknown>>) {
      const id = str(raw?.task_id)
      if (!id || raw.ambient === true) continue
      live.add(id)
      const task = this.tasks.get(id)
      const parentTaskId = str(raw.parent_task_id)
      if (!task) {
        this.tasks.set(id, {
          taskId: id,
          description: str(raw.description) ?? '',
          status: 'running',
          background: true,
          startedAt: now,
          ...pick(raw, undefined),
        })
        changed = true
        continue
      }
      if (!task.background) {
        task.background = true
        changed = true
      }
      if (parentTaskId && parentTaskId !== task.parentTaskId) {
        task.parentTaskId = parentTaskId
        changed = true
      }
    }
    // A background task that left the set with no bookend of its own ended.
    for (const task of this.tasks.values()) {
      if (task.status !== 'running' || !task.background || live.has(task.taskId)) continue
      task.status = 'done'
      task.endedAt = now
      changed = true
    }
    if (changed) this.trim()
    return changed
  }

  private trim(): void {
    const ended = this.list()
      .filter((t) => t.status !== 'running')
      .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
    for (const t of ended.slice(ENDED_TASKS_KEPT)) this.tasks.delete(t.taskId)
  }
}

function pick(msg: Record<string, unknown>, known: SubagentTask | undefined): Partial<SubagentTask> {
  const taskType = str(msg.task_type) ?? known?.taskType
  const subagentType = str(msg.subagent_type) ?? known?.subagentType
  const parentTaskId = str(msg.parent_task_id) ?? known?.parentTaskId
  const toolUseId = str(msg.tool_use_id) ?? known?.toolUseId
  return {
    ...(taskType ? { taskType } : {}),
    ...(subagentType ? { subagentType } : {}),
    ...(parentTaskId ? { parentTaskId } : {}),
    ...(toolUseId ? { toolUseId } : {}),
  }
}
