/**
 * What keeps a child chat's state true between its reports, and what stops it.
 *
 * - `NativeSubagents`: the Agent/Task calls of each thread that still run. A
 *   child with one running shows Working, is never reaped, and its turn end is
 *   not "stopped without a report".
 * - `ChildTaskNotes`: whether a child told its parent anything since its last
 *   task (the brief, or a message from its parent). Switchboard writes at most
 *   one `stopped`, `failed` or `blocked` wake per task, and none after the
 *   child's own report.
 * - `treePids` and `killLeft`: end what is left of a stopped agent's process
 *   tree. The idle rule itself is `provider/idle-agents.ts`.
 */
import { isSubagentToolName, isAsyncAgentLaunch } from '@shared/subagent-steps'
import type { HubWakeKind } from '@shared/hub'
import type { RuntimeEvent } from '@shared/provider-events'
import { createMainLogger } from '../logger'
import { defaultPs, parsePs, processTree } from './hub-measure'

const log = createMainLogger('hub:stop')

export interface SubagentCounts {
  running: number
  done: number
  failed: number
}

export class NativeSubagents {
  private readonly running = new Map<string, Set<string>>()
  private readonly ended = new Map<string, { done: number; failed: number }>()

  observe(event: RuntimeEvent): void {
    switch (event.type) {
      case 'tool.started': {
        // A subagent's own Agent call runs inside its topmost one.
        if (event.parentToolCallId || !isSubagentToolName(event.toolName)) return
        const set = this.running.get(event.threadId)
        if (set) set.add(event.toolId)
        else this.running.set(event.threadId, new Set([event.toolId]))
        return
      }
      case 'tool.completed':
        if (!this.running.get(event.threadId)?.has(event.toolId)) return
        // A background agent runs on until its notice.
        if (!event.isError && event.output !== undefined && isAsyncAgentLaunch(event.output)) return
        this.end(event.threadId, event.toolId, !event.isError)
        return
      case 'task.notification':
        if (event.toolUseId) this.end(event.threadId, event.toolUseId, event.status === 'completed')
        return
      case 'status':
        // The process is gone, and its subagents with it.
        if (event.status === 'stopped' || event.status === 'error') this.running.delete(event.threadId)
        return
    }
  }

  runningOf(threadId: string): number {
    return this.running.get(threadId)?.size ?? 0
  }

  countsOf(threadId: string): SubagentCounts {
    const ended = this.ended.get(threadId) ?? { done: 0, failed: 0 }
    return { running: this.runningOf(threadId), ...ended }
  }

  /** The session is gone: nothing of it is counted any more. */
  clear(threadId: string): void {
    this.running.delete(threadId)
    this.ended.delete(threadId)
  }

  /** The thread was stopped: its subagents count as failed. */
  stopped(threadId: string): void {
    const set = this.running.get(threadId)
    if (!set) return
    for (const id of [...set]) this.end(threadId, id, false)
  }

  private end(threadId: string, toolId: string, ok: boolean): void {
    const set = this.running.get(threadId)
    if (!set?.delete(toolId)) return
    if (set.size === 0) this.running.delete(threadId)
    const ended = this.ended.get(threadId) ?? { done: 0, failed: 0 }
    if (ok) ended.done++
    else ended.failed++
    this.ended.set(threadId, ended)
  }
}

/**
 * Per child root id, whether it told its parent something since its last
 * task. A child with no task in this process is never noted on its own: a
 * restart wake covers it.
 */
export class ChildTaskNotes {
  private readonly told = new Map<string, boolean>()

  task(childId: string): void {
    this.told.set(childId, false)
  }

  /** The child reported, or Switchboard wrote a wake for it. */
  tell(childId: string): void {
    if (this.told.has(childId)) this.told.set(childId, true)
  }

  /** True once per task: the first wake Switchboard writes on its own since the child's last task. */
  claim(childId: string): boolean {
    if (this.told.get(childId) !== false) return false
    this.told.set(childId, true)
    return true
  }
}

/** Time between SIGTERM and SIGKILL for what is left of a stopped tree. */
const KILL_GRACE_MS = 2_000
const KILL_POLL_MS = 100

export interface HubReaperIo {
  ps(): Promise<string>
  alive(pid: number): boolean
  kill(pid: number, signal: NodeJS.Signals): void
  wait(ms: number): Promise<void>
}

const defaultIo: HubReaperIo = {
  ps: defaultPs,
  alive: (pid) => {
    try {
      process.kill(pid, 0)
      return true
    } catch (err) {
      // EPERM: it exists, under another user.
      return (err as NodeJS.ErrnoException).code === 'EPERM'
    }
  },
  kill: (pid, signal) => process.kill(pid, signal),
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}

/** The pids of an agent's process tree, read before its session stops: after that its children move to another parent. */
export async function treePids(pid: number | null, io: HubReaperIo = defaultIo, childId = ''): Promise<number[]> {
  if (!pid) return []
  try {
    return (processTree(parsePs(await io.ps()), pid) ?? []).map((r) => r.pid)
  } catch (err) {
    log.warn(`could not list the processes of child ${childId}; only its session is stopped`, err)
    return []
  }
}

/** SIGTERM to every process of `pids` still alive, then SIGKILL to what is left after the grace time. */
export async function killLeft(pids: number[], io: HubReaperIo = defaultIo): Promise<number> {
  const left = pids.filter((p) => p > 1 && p !== process.pid && io.alive(p))
  if (left.length === 0) return 0
  for (const p of left) signal(io, p, 'SIGTERM')
  for (let waited = 0; waited < KILL_GRACE_MS && left.some((p) => io.alive(p)); waited += KILL_POLL_MS)
    await io.wait(KILL_POLL_MS)
  for (const p of left) if (io.alive(p)) signal(io, p, 'SIGKILL')
  return left.length
}

function signal(io: HubReaperIo, pid: number, sig: NodeJS.Signals): void {
  try {
    io.kill(pid, sig)
  } catch (err) {
    log.warn(`could not send ${sig} to ${pid}`, err)
  }
}
