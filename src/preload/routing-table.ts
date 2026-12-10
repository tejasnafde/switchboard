/**
 * Resolves which machine a renderer call targets, for the TransportRouter.
 *
 * Most calls carry their resource id as the first argument (a string threadId or
 * terminal id, or an options object with `threadId` / `id`); the renderer binds
 * that id to a machine when it creates the session or terminal, so subsequent
 * calls follow it. Create-style calls have no id yet, so they carry an explicit
 * `machineId` on the payload. Anything unbound or unknown stays local.
 */

/**
 * Priority when args[0] is an object: `threadId` and `conversationId` name a
 * chat session, `id` a generic resource (terminal, etc), and the path-shaped
 * keys (repoRoot / projectPath / workspaceRoot / cwd) let files/git/lsp/kanban
 * calls route by the project path a machine is bound to.
 */
// `fromThreadId` covers peer messages, whose payload names two threads and
// neither of them `threadId`. The SENDING thread decides the backend: both
// ends of a delivery live on it.
const OBJECT_KEY_PRIORITY = [
  'threadId',
  'fromThreadId',
  'conversationId',
  'sourceConversationId',
  'id',
  'repoRoot',
  'projectPath',
  'workspaceRoot',
  'cwd',
] as const

/** Extract the routing key (resource id) from a call's args, or null. */
export function routingKey(args: unknown[]): string | null {
  const first = args[0]
  if (typeof first === 'string') return first
  if (first && typeof first === 'object') {
    const o = first as Record<string, unknown>
    for (const key of OBJECT_KEY_PRIORITY) {
      if (typeof o[key] === 'string') return o[key] as string
    }
  }
  return null
}

/** One spelling per path, so `/repo/` and `/repo` bind together. */
function pathKey(path: string): string {
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path
}

export class RoutingTable {
  private readonly bindings = new Map<string, string>()
  /** Project path to every machine that has it, 'local' included: the same
   *  absolute path can exist on two machines, so a path never names one alone. */
  private readonly paths = new Map<string, Set<string>>()
  /** The machine of the chat in front of the user; it breaks a path tie. */
  private focus = 'local'

  bind(resourceId: string, machineId: string): void {
    if (machineId === 'local') this.bindings.delete(resourceId)
    else this.bindings.set(resourceId, machineId)
  }

  unbind(resourceId: string): void {
    this.bindings.delete(resourceId)
  }

  /** Record that `machineId` has a project at `path`. Several machines can. */
  bindPath(path: string, machineId: string): void {
    const key = pathKey(path)
    const machines = this.paths.get(key) ?? new Set<string>()
    machines.add(machineId)
    this.paths.set(key, machines)
  }

  unbindPath(path: string, machineId: string): void {
    const key = pathKey(path)
    const machines = this.paths.get(key)
    if (!machines) return
    machines.delete(machineId)
    if (machines.size === 0) this.paths.delete(key)
  }

  /** The active chat's machine: a path that several machines have routes here. */
  setFocus(machineId: string): void {
    this.focus = machineId
  }

  forgetMachine(machineId: string): void {
    for (const [id, m] of this.bindings) if (m === machineId) this.bindings.delete(id)
    for (const path of [...this.paths.keys()]) this.unbindPath(path, machineId)
  }

  /** One machine for a path: the only one, else the focused one, else local, else the first bound. */
  private resolvePath(path: string): string | null {
    const machines = this.paths.get(pathKey(path))
    if (!machines || machines.size === 0) return null
    if (machines.size === 1) return machines.values().next().value as string
    if (machines.has(this.focus)) return this.focus
    if (machines.has('local')) return 'local'
    return machines.values().next().value as string
  }

  /** The machine of a chat known by several ids (its root and rotated session ids): the first one bound, else local. */
  resolveThread(familyIds: readonly string[]): string {
    for (const id of familyIds) {
      const machineId = this.bindings.get(id)
      if (machineId) return machineId
    }
    return 'local'
  }

  resolve(_channel: string, args: unknown[]): string {
    const first = args[0]
    if (first && typeof first === 'object') {
      const input = first as Record<string, unknown>
      if (typeof input.machineId === 'string') return input.machineId
      const repository = input.repository
      if (
        repository &&
        typeof repository === 'object' &&
        typeof (repository as Record<string, unknown>).machineId === 'string'
      ) {
        return (repository as Record<string, string>).machineId
      }
    }
    const key = routingKey(args)
    if (!key) return 'local'
    return this.bindings.get(key) ?? this.resolvePath(key) ?? 'local'
  }
}
