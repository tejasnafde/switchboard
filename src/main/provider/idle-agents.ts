/**
 * Stops the agent process of a chat left idle, for every chat and agent
 * (`agents.idleStopMinutes`; a child that reported uses `hub.idleReapMinutes`).
 * The registry keeps the chat as a live, idle session and starts the agent
 * again for its next message (`ProviderRegistry.wakeParked`).
 *
 * One rule says what counts as idle, and anything that cannot be read keeps
 * the agent: the registry's own state (`hold`), what the adapter knows
 * (`agentHolds`), and the process tree (`unknownProcesses`).
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createMainLogger } from '../logger'
import { perfSpan } from '../perf'
import { windowsCommandPs } from '../windows-ps'

const log = createMainLogger('provider:idle')
const execFileP = promisify(execFile)

export const IDLE_AGENT_TICK_MS = 60_000
/** Longest wait for an agent, or for `ps`, to say what still runs. */
const READ_TIMEOUT_MS = 10_000

export interface AgentProcess {
  pid: number
  ppid: number
  /** Start time in ms, whole seconds. */
  startedAt: number
  command: string
}

/** `ps -A -ww -o pid=,ppid=,lstart=,command=` in the C locale. */
export function parseAgentPs(out: string): AgentProcess[] {
  const rows: AgentProcess[] = []
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(line)
    const startedAt = m ? Date.parse(m[3]!) : NaN
    if (m && Number.isFinite(startedAt)) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), startedAt, command: m[4]! })
  }
  return rows
}

async function agentPs(): Promise<string> {
  if (process.platform === 'win32') return windowsCommandPs()
  const { stdout } = await execFileP('ps', ['-A', '-ww', '-o', 'pid=,ppid=,lstart=,command='], {
    maxBuffer: 16 * 1024 * 1024,
    timeout: READ_TIMEOUT_MS,
    env: { ...process.env, LC_ALL: 'C' },
  })
  return stdout
}

function withinReadTime<T>(read: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('the agent did not answer in time')), READ_TIMEOUT_MS)
  })
  return Promise.race([read, late]).finally(() => clearTimeout(timer))
}

const executable = (command: string): string => command.split(' ', 1)[0]!

/**
 * Helpers known by name, since they start at any time: git's file watcher,
 * which Claude Code runs through a `sh` for most of a chat, and our own bridge.
 */
const HELPER_COMMAND = / fsmonitor--daemon run$|[\\/]switchboard-mcp\.cjs"?$/

/**
 * The agent's process tree, and what in it may be work. Null when the agent is
 * not in `rows`.
 *
 * An agent starts its helpers (MCP servers, the Switchboard bridge, its own
 * workers) before its first tool call, and can start no work before it. So a
 * process that started before that call is a helper, with everything below it,
 * and any later one may be work, unless `HELPER_COMMAND` names it. The agent's own workers run commands for it,
 * so what is below one is judged by its own start time.
 *
 * `toolTimes` holds the first tool call of each turn; only calls made by this
 * process count. `ps` reports whole seconds, so a helper must be a full second older.
 */
export function unknownProcesses(
  rows: readonly AgentProcess[],
  agentPid: number,
  toolTimes: readonly number[],
): { tree: number[]; unknown: number[] } | null {
  const root = rows.find((r) => r.pid === agentPid)
  if (!root) return null
  const firstTool = toolTimes.find((at) => at >= root.startedAt) ?? Infinity
  const below = new Map<number, AgentProcess[]>()
  for (const r of rows) below.set(r.ppid, [...(below.get(r.ppid) ?? []), r])
  const tree: number[] = []
  const unknown: number[] = []
  const seen = new Set<number>()
  const visit = (r: AgentProcess, helper: boolean): void => {
    if (seen.has(r.pid)) return
    seen.add(r.pid)
    tree.push(r.pid)
    const known = helper || r === root || r.startedAt + 1000 <= firstTool || HELPER_COMMAND.test(r.command.trimEnd())
    if (!known) unknown.push(r.pid)
    const worker = executable(r.command) === executable(root.command)
    for (const child of below.get(r.pid) ?? []) visit(child, helper || (known && !worker))
  }
  visit(root, false)
  return { tree, unknown }
}

export interface IdleAgentHost {
  /** Every chat whose agent may run, with its idle minutes (null: never stopped). */
  chats(): Array<{ threadId: string; minutes: number | null }>
  /** Why the registry says the chat is not idle, or null. */
  hold(threadId: string): string | null
  /** Why the adapter says so. Null: it cannot tell. */
  agentHolds(threadId: string): Promise<string[] | null>
  agentPid(threadId: string): number | null
  toolTimes(threadId: string): readonly number[]
  /** Counts the agent's events, to see one that arrived during a check. */
  activity(threadId: string): number
  /** Stops the agent and keeps the chat. `pids` is its tree, read before the stop. */
  park(threadId: string, pids: number[]): Promise<{ killed: number }>
}

export class IdleAgentReaper {
  private timer: ReturnType<typeof setInterval> | null = null
  private readonly idleSince = new Map<string, number>()
  private readonly lastHold = new Map<string, string>()
  private ticking = false

  constructor(
    private readonly host: IdleAgentHost,
    private readonly ps: () => Promise<string> = agentPs,
    private readonly now: () => number = Date.now,
  ) {}

  start(intervalMs = IDLE_AGENT_TICK_MS): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      this.tick().catch((err) => log.warn('idle agent check failed', err))
    }, intervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** A turn ended, or a background task changed: the chat's idle time starts now. */
  restartClock(threadId: string): void {
    this.idleSince.set(threadId, this.now())
  }

  async tick(): Promise<void> {
    if (this.ticking) return
    this.ticking = true
    try {
      const chats = this.host.chats()
      const seen = new Set(chats.map((c) => c.threadId))
      for (const id of [...this.idleSince.keys()]) if (!seen.has(id)) this.idleSince.delete(id)
      for (const id of [...this.lastHold.keys()]) if (!seen.has(id)) this.lastHold.delete(id)
      for (const { threadId, minutes } of chats) await this.look(threadId, minutes)
    } finally {
      this.ticking = false
    }
  }

  private async look(threadId: string, minutes: number | null): Promise<void> {
    const now = this.now()
    const hold = this.host.hold(threadId)
    if (hold) {
      this.idleSince.set(threadId, now)
      this.skipped(threadId, hold)
      return
    }
    const since = this.idleSince.get(threadId) ?? now
    this.idleSince.set(threadId, since)
    if (minutes === null || now - since < minutes * 60_000) return
    const before = this.host.activity(threadId)
    const check = perfSpan('agent.idle-check', { thread: threadId })
    const found = await this.check(threadId).catch((err) => {
      log.warn(`could not check idle chat ${threadId}; its agent stays`, err)
      return 'unreadable'
    })
    // A message or the agent's own work may have started during the check.
    // Nothing is awaited from here to `park`, so nothing can start in between.
    const kept =
      typeof found === 'string'
        ? found
        : (this.host.hold(threadId) ?? (this.host.activity(threadId) === before ? null : 'activity'))
    check.end({ outcome: kept ?? 'idle' })
    if (kept !== null || typeof found === 'string') {
      // The agent answers the end of its work with a new turn, so that work's end starts the clock.
      this.idleSince.set(threadId, this.now())
      return this.skipped(threadId, kept ?? '')
    }
    this.lastHold.delete(threadId)
    this.idleSince.delete(threadId)
    const span = perfSpan('agent.idle-stop', { thread: threadId, idleMin: Math.round((now - since) / 60_000) })
    try {
      const { killed } = await this.host.park(threadId, found)
      span.end({ outcome: 'stopped', processes: found.length, killed })
    } catch (err) {
      span.end({ outcome: 'failed', processes: found.length })
      log.warn(`could not stop the idle agent of ${threadId}`, err)
    }
  }

  /** The agent's process tree when it may be stopped, else why not. */
  private async check(threadId: string): Promise<number[] | string> {
    const holds = await withinReadTime(this.host.agentHolds(threadId))
    if (!holds) return 'unreadable'
    if (holds.length > 0) return holds.join('+')
    const pid = this.host.agentPid(threadId)
    if (!pid) return 'no_pid'
    const found = unknownProcesses(parseAgentPs(await this.ps()), pid, this.host.toolTimes(threadId))
    if (!found) return 'unreadable'
    if (found.unknown.length > 0) return 'unknown_process'
    return found.tree
  }

  private skipped(threadId: string, reason: string): void {
    if (this.lastHold.get(threadId) === reason) return
    this.lastHold.set(threadId, reason)
    log.debug('agent kept', { threadId, reason })
  }
}
