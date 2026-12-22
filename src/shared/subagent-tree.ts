/**
 * One tree per chat of the work it handed off: its hub children, the chats it
 * started with the bridge's `start_chat`, and the Claude subagents and
 * background tasks of its own session (and of each child's session). Built by
 * the backend (`ProviderRegistry.subagentTree`), read by every client through
 * `provider:subagent-tree` (capability `subagent_tree_v1`), so the desktop
 * panel and both phones show the same nodes, states and words.
 *
 * Pure: no I/O, no clock. Android ports `formatSubagentRunningTime` and
 * `subagentStatusWord` (`SubagentTree.kt`); both run
 * `tests/fixtures/subagent-tree-cases.json`.
 */

/** Advertised by a backend that answers `provider:subagent-tree`. */
export const SUBAGENT_TREE_CAPABILITY = 'subagent_tree_v1'

/** At most this many nodes leave the backend, so one runaway agent cannot grow a phone frame. */
export const SUBAGENT_TREE_MAX_NODES = 200

export type SubagentNodeKind = 'hub_child' | 'started_chat' | 'claude_task'

/**
 * `running`: work is going on. `waiting`: it waits for the user (an approval,
 * a question, a usage limit). `idle`: a chat with no turn running.
 * `done`, `failed`, `stopped`: a task or a settled child that ended.
 */
export type SubagentNodeStatus = 'running' | 'waiting' | 'idle' | 'done' | 'failed' | 'stopped'

export const SUBAGENT_NODE_STATUSES: readonly SubagentNodeStatus[] = [
  'running',
  'waiting',
  'idle',
  'done',
  'failed',
  'stopped',
]

export interface SubagentTreeNode {
  /** Unique in the tree: `hub:<chat id>`, `chat:<chat id>`, `task:<owner chat id>:<task id>`. */
  id: string
  kind: SubagentNodeKind
  title: string
  /** The backend's state words for this node ("Needs you", "Explore", ...). */
  label: string
  status: SubagentNodeStatus
  /** Epoch ms when the work began, or null when unknown. */
  startedAt: number | null
  /** Epoch ms when it ended, or null while it runs or when unknown. */
  endedAt: number | null
  /** The chat Open goes to: the node's own chat, or for a task the chat it runs in. */
  chat: SubagentChatRef | null
  /** For a `claude_task`: the SDK's task id (what a stop names). */
  taskId?: string
  /** For a `claude_task`: true for a background task (one the agent does not wait on). */
  background?: true
  children: SubagentTreeNode[]
}

/** Enough of a chat to open it the sidebar way (the shape of `HubChatRef`). */
export interface SubagentChatRef {
  /** Root conversation id. */
  id: string
  /** Every id of the chat's thread, so a client finds the one it has open. */
  familyIds: string[]
  title: string
  agentType: string
  projectPath: string
  /** The worktree it runs in, when it has its own. */
  worktreePath?: string | null
  updatedAt: number
}

export interface SubagentTree {
  chatId: string
  nodes: SubagentTreeNode[]
}

export const EMPTY_SUBAGENT_TREE = (chatId: string): SubagentTree => ({ chatId, nodes: [] })

/** A Claude task as the adapter tracks it from the SDK's task events. */
export interface SubagentTask {
  taskId: string
  description: string
  /** `local_agent`, `local_bash`, `monitor`, ... (the SDK's `task_type`). */
  taskType?: string
  /** For an agent task: its type, such as `general-purpose` or `Explore`. */
  subagentType?: string
  /** The task id of the subagent that launched this one; absent when the main thread did. */
  parentTaskId?: string
  /** The Agent/Task tool call that started it. */
  toolUseId?: string
  status: 'running' | 'done' | 'failed' | 'stopped'
  background: boolean
  startedAt: number
  endedAt?: number
}

/** The node of every task of the chat `owner`, nested by `parentTaskId`. An unknown parent means top level. */
export function taskNodes(owner: SubagentChatRef, tasks: readonly SubagentTask[]): SubagentTreeNode[] {
  const byId = new Map<string, SubagentTreeNode>()
  for (const t of tasks) {
    byId.set(t.taskId, {
      id: `task:${owner.id}:${t.taskId}`,
      kind: 'claude_task',
      title: t.description || 'Subagent',
      label: taskLabel(t),
      status: t.status,
      startedAt: t.startedAt,
      endedAt: t.endedAt ?? null,
      chat: owner,
      taskId: t.taskId,
      ...(t.background ? { background: true as const } : {}),
      children: [],
    })
  }
  const roots: SubagentTreeNode[] = []
  for (const t of tasks) {
    const node = byId.get(t.taskId)!
    const parent = t.parentTaskId && t.parentTaskId !== t.taskId ? byId.get(t.parentTaskId) : undefined
    if (parent && !isAncestor(node, parent)) parent.children.push(node)
    else roots.push(node)
  }
  return roots
}

function isAncestor(node: SubagentTreeNode, of: SubagentTreeNode): boolean {
  if (node === of) return true
  return node.children.some((c) => isAncestor(c, of))
}

function taskLabel(t: SubagentTask): string {
  const kind =
    t.subagentType ??
    (t.taskType === 'local_bash' ? 'Shell' : t.taskType === 'monitor' ? 'Monitor' : t.taskType ? 'Task' : 'Subagent')
  return t.background ? `${kind}, background` : kind
}

/**
 * A hub child's state (`shared/hub.ts` `ChildState`) as a tree status, grouped
 * as the sidebar's child dot groups them (`childDot`): a reported result is
 * done, a paused child idle.
 */
export function hubChildNodeStatus(state: string): SubagentNodeStatus {
  switch (state) {
    case 'starting':
    case 'working':
      return 'running'
    case 'needs_you':
    case 'asked_hub':
    case 'limited':
    case 'blocked':
      return 'waiting'
    case 'failed':
      return 'failed'
    case 'result_ready':
    case 'settled':
      return 'done'
    default:
      return 'idle'
  }
}

/** A chat started with start_chat: running while its turn runs, waiting on an open card, else idle. */
export function startedChatNodeStatus(c: { running: boolean; blockingRequest: boolean }): SubagentNodeStatus {
  if (c.blockingRequest) return 'waiting'
  return c.running ? 'running' : 'idle'
}

/** The hub children by chat id, and the rest (started chats and the chat's own tasks): the Hub tab lists the two apart. */
export function splitHubNodes(nodes: readonly SubagentTreeNode[]): {
  hub: ReadonlyMap<string, SubagentTreeNode>
  rest: SubagentTreeNode[]
} {
  const hub = new Map<string, SubagentTreeNode>()
  const rest: SubagentTreeNode[] = []
  for (const n of nodes) {
    if (n.kind === 'hub_child' && n.chat) hub.set(n.chat.id, n)
    else rest.push(n)
  }
  return { hub, rest }
}

/** Every node in the tree, depth first. */
export function flattenSubagentTree(nodes: readonly SubagentTreeNode[]): SubagentTreeNode[] {
  const out: SubagentTreeNode[] = []
  const walk = (list: readonly SubagentTreeNode[]) => {
    for (const n of list) {
      out.push(n)
      walk(n.children)
    }
  }
  walk(nodes)
  return out
}

/** Keeps the first `max` nodes in depth-first order; a cut node loses its children too. */
export function capSubagentTree(nodes: readonly SubagentTreeNode[], max = SUBAGENT_TREE_MAX_NODES): SubagentTreeNode[] {
  let left = max
  const cut = (list: readonly SubagentTreeNode[]): SubagentTreeNode[] => {
    const kept: SubagentTreeNode[] = []
    for (const n of list) {
      if (left <= 0) break
      left--
      kept.push({ ...n, children: cut(n.children) })
    }
    return kept
  }
  return cut(nodes)
}

/** How many nodes run now, children included. */
export function runningSubagentCount(nodes: readonly SubagentTreeNode[]): number {
  return flattenSubagentTree(nodes).filter((n) => n.status === 'running').length
}

/** Milliseconds the node has run (to its end, or to `now` while it runs), or null when its start is unknown. */
export function subagentRunningMs(node: Pick<SubagentTreeNode, 'startedAt' | 'endedAt'>, now: number): number | null {
  if (node.startedAt === null) return null
  return Math.max(0, (node.endedAt ?? now) - node.startedAt)
}

/** "12s", "3m 05s", "1h 04m", "2d 3h". */
export function formatSubagentRunningTime(ms: number): string {
  const s = Math.floor(Math.max(0, ms) / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, '0')}m`
  return `${Math.floor(h / 24)}d ${h % 24}h`
}

const STATUS_WORDS: Record<SubagentNodeStatus, string> = {
  running: 'Running',
  waiting: 'Waiting',
  idle: 'Idle',
  done: 'Done',
  failed: 'Failed',
  stopped: 'Stopped',
}

export function subagentStatusWord(status: SubagentNodeStatus): string {
  return STATUS_WORDS[status]
}

const KIND_WORDS: Record<SubagentNodeKind, string> = {
  hub_child: 'Child chat',
  started_chat: 'Started chat',
  claude_task: 'Subagent',
}

export function subagentKindWord(kind: SubagentNodeKind): string {
  return KIND_WORDS[kind]
}

// ---------------------------------------------------------------------------
// Wire parsing (phones and the desktop renderer read the same shape)

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const optNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const KINDS: ReadonlySet<string> = new Set(['hub_child', 'started_chat', 'claude_task'])

function parseChatRef(v: unknown): SubagentChatRef | null {
  if (!isObj(v) || typeof v.id !== 'string') return null
  const familyIds = Array.isArray(v.familyIds) ? v.familyIds.filter((x): x is string => typeof x === 'string') : []
  return {
    id: v.id,
    familyIds: familyIds.length > 0 ? familyIds : [v.id],
    title: typeof v.title === 'string' ? v.title : '',
    agentType: typeof v.agentType === 'string' ? v.agentType : 'claude-code',
    projectPath: typeof v.projectPath === 'string' ? v.projectPath : '',
    worktreePath: typeof v.worktreePath === 'string' ? v.worktreePath : null,
    updatedAt: optNum(v.updatedAt) ?? 0,
  }
}

function parseNode(v: unknown, depth: number): SubagentTreeNode | null {
  if (!isObj(v) || depth > 16) return null
  const { id, kind, title, label, status } = v
  if (typeof id !== 'string' || typeof kind !== 'string' || !KINDS.has(kind)) return null
  if (typeof status !== 'string' || !(SUBAGENT_NODE_STATUSES as readonly string[]).includes(status)) return null
  const children = Array.isArray(v.children)
    ? v.children.map((c) => parseNode(c, depth + 1)).filter((c): c is SubagentTreeNode => c !== null)
    : []
  return {
    id,
    kind: kind as SubagentNodeKind,
    title: typeof title === 'string' ? title : '',
    label: typeof label === 'string' ? label : '',
    status: status as SubagentNodeStatus,
    startedAt: optNum(v.startedAt),
    endedAt: optNum(v.endedAt),
    chat: parseChatRef(v.chat),
    ...(typeof v.taskId === 'string' ? { taskId: v.taskId } : {}),
    ...(v.background === true ? { background: true as const } : {}),
    children,
  }
}

/** A tree off the wire; null when it is not one. Nodes it cannot read are dropped. */
export function parseSubagentTree(value: unknown): SubagentTree | null {
  if (!isObj(value) || typeof value.chatId !== 'string' || !Array.isArray(value.nodes)) return null
  const nodes = value.nodes.map((n) => parseNode(n, 0)).filter((n): n is SubagentTreeNode => n !== null)
  return { chatId: value.chatId, nodes: capSubagentTree(nodes) }
}
