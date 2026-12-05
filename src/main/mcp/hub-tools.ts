/**
 * The hub tools on the Switchboard MCP server, only while the `hub_children`
 * flag is on (the registry decides when it builds a chat's tool list). A chat
 * that is not an open child gets the parent tools `start_children`,
 * `list_children`, `read_child`, `interrupt_child`, `move_child` and `settle_children`; an open child gets
 * `report_to_hub` and `own_dependencies`. A parent on the desktop also gets
 * `list_machines` while `hub_remote_children` is on. Starting is
 * `HubStarter`'s; this binds it to MCP and gathers what `list_children` reports.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  HUB_MAX_TASKS_PER_BATCH,
  HUB_OPEN_CHILDREN_MAX,
  HUB_REPORT_STATUSES,
  hubOpenChildrenText,
  hubReportStatus,
  type HubCardKind,
  isOpenChildPhase,
  parseHubTasks,
  type HubReportStatus,
} from '@shared/hub'
import {
  formatHubMachineList,
  parseGitRemoteFetchUrls,
  LOCAL_MACHINE_ID,
  type HubMachineDescription,
  type HubMachineEntry,
} from '@shared/hub-remote'
import { RUNTIME_MODES, type RuntimeEvent, type RuntimeMode } from '@shared/provider-events'
import { getConversationById, getLimitResume, lastHubWakes, listHubChildren } from '../db/database'
import { listProviderInstances } from '../db/provider-instances'
import type { ChatResources } from '../hub/hub-measure'
import type { HubRemoteChildFacts } from '../hub/hub-remote-control'
import type { HubChildRow } from '../db/database'
import type { SubagentCounts } from '../hub/hub-stop'
import type { HubParentContext, HubStarter } from '../hub/hub-start'
import { childConflicts, type ChildConflict } from '../hub/hub-settle'
import { createMainLogger } from '../logger'
import { toolText, type McpTool, type McpToolResult } from './mcp-session'

const log = createMainLogger('mcp:hub-tools')
const execFileP = promisify(execFile)

export const START_CHILDREN_TOOL = 'start_children'
export const LIST_CHILDREN_TOOL = 'list_children'
export const OWN_DEPENDENCIES_TOOL = 'own_dependencies'
export const READ_CHILD_TOOL = 'read_child'
export const INTERRUPT_CHILD_TOOL = 'interrupt_child'
export const MOVE_CHILD_TOOL = 'move_child'
export const SETTLE_CHILDREN_TOOL = 'settle_children'
export const REPORT_TO_HUB_TOOL = 'report_to_hub'
export const LIST_MACHINES_TOOL = 'list_machines'

/** The desktop's own name in `list_machines`. */
export const LOCAL_MACHINE_NAME = 'This desktop'

/** The hub paragraph of the MCP instructions, for a chat that has the parent tools. Kept short: every such chat pays for it. */
export const HUB_INSTRUCTIONS = [
  'start_children starts child chats: each is an agent on one task, by default in its own worktree and branch.',
  'A child cannot see this chat, so each brief must stand on its own. list_children shows their state; do not poll',
  'it in a loop. Their reports reach you as one Switchboard update turn while you are idle: a summary per child and',
  'a read_child line; call read_child only when you need the full report. You merge their branches yourself with git.',
  'When this chat works in the main checkout, ask the user before you merge into a branch checked out there.',
  'A child stopped by a usage limit resumes by itself at the reset; move_child can move it to another account of',
  'its agent now, and it moves a working child to an account with more room at the end of its current turn.',
  'When you move one, tell the user what you moved and why in your next message.',
  'Once their work is merged, settle_children ends the finished children and removes their clean, merged worktrees;',
  'give it childIds to end exactly the children you name.',
].join(' ')

/** Added to `HUB_INSTRUCTIONS` only for a chat that has `list_machines`. */
export const LIST_MACHINES_INSTRUCTIONS =
  'list_machines shows the machines this desktop reaches: their agents, accounts, models and checkouts of this project.'

export interface ListMachinesToolContext {
  /** The calling chat's project folder, whose git remotes pick the matching projects. */
  projectPath(): string
  /** This desktop, through the same builder `hub-remote:describe` uses. */
  describeLocal(): Promise<HubMachineDescription>
  /** Every other machine, from the hub client's cache. */
  remoteEntries(): Promise<HubMachineEntry[]>
  remoteUrls?(cwd: string): Promise<string[]>
}

/** `list_machines`: read only, no card. */
export function buildListMachinesTool(ctx: ListMachinesToolContext): McpTool {
  const remotesOf = ctx.remoteUrls ?? gitRemoteUrls
  return {
    name: LIST_MACHINES_TOOL,
    description: [
      'List the machines this desktop reaches, this desktop first: id, name, transport, status, OS, the agents with a',
      "login and their accounts and models, the checkouts of this chat's repository there with their branch, free",
      'disk, open children and free run slots per account. A machine that is not connected shows its last answer',
      'and its age. Models are per account: start a child on an account that lists the model.',
    ].join(' '),
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { title: 'List machines', readOnlyHint: true, openWorldHint: false },
    async call() {
      const projectPath = ctx.projectPath()
      const [local, remote, callerRemotes] = await Promise.all([
        ctx.describeLocal().catch((err: unknown) => {
          log.warn('could not describe this desktop for list_machines', err)
          return null
        }),
        ctx.remoteEntries().catch((err: unknown) => {
          log.warn('could not read the remote machines for list_machines', err)
          return []
        }),
        projectPath ? remotesOf(projectPath) : Promise.resolve([]),
      ])
      const self: HubMachineEntry = {
        id: LOCAL_MACHINE_ID,
        name: LOCAL_MACHINE_NAME,
        transport: 'local',
        status: 'connected',
        description: local,
        ageMs: null,
        problem: local ? null : 'could not read this desktop',
        canStart: false,
      }
      return toolText(formatHubMachineList([self, ...remote], callerRemotes))
    },
  }
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

async function gitRemoteUrls(cwd: string): Promise<string[]> {
  try {
    const { stdout } = await execFileP('git', ['-C', cwd, 'remote', '-v'], { timeout: 5_000 })
    return parseGitRemoteFetchUrls(stdout)
  } catch (err) {
    log.debug('no git remotes for the calling chat', err)
    return []
  }
}

/** "waiting for approval since 14:05" and the card, or null. Local time of this machine. */
export function waitingText(card: { kind: HubCardKind; summary: string; at: number } | null) {
  if (!card) return null
  const d = new Date(card.at)
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  return {
    card: card.kind,
    state: `waiting for ${card.kind === 'plan' ? 'a plan review' : card.kind} since ${hhmm}`,
    summary: card.summary,
  }
}

export interface HubMcpToolContext {
  /** The calling chat as it is now (mode, folder, agent). */
  parent(): HubParentContext
  /** The tool of this chat that lists accounts and their models, named in the descriptions. Absent: none. */
  accountsTool?: 'list_machines' | 'list_agents' | null
  starter: Pick<HubStarter, 'propose' | 'waitingForSlot' | 'lastTurnOf' | 'diskUseOf' | 'remoteChildFacts'>
  /** `list_machines` is offered too: `start_children` documents `machine`. */
  machines?: boolean
  resources(threadId: string): ChatResources | undefined
  publish(event: RuntimeEvent): void
  /** `read_child`, bound to the calling parent. */
  read(args: Record<string, unknown>): Promise<McpToolResult>
  /** `interrupt_child`: stops one of the calling parent's open children. */
  interrupt(childId: string): Promise<McpToolResult>
  /** `move_child`: one of the calling parent's children goes on under another account of its agent. */
  move(childId: string, providerInstanceId: string): Promise<McpToolResult>
  /** `settle_children`: ends the named children, or the finished ones, through a card in ask mode. */
  settle(childIds?: readonly string[]): Promise<McpToolResult>
  /** The child's own Agent/Task calls. */
  subagents(childId: string): SubagentCounts
  /** The oldest card the child waits on for the user. Absent: none shown. */
  waiting?(childId: string): { kind: HubCardKind; summary: string; at: number } | null
  gitStats?(cwd: string, base: string): Promise<GitStats | null>
  conflicts?: typeof childConflicts
  /** Children on other machines: their views, read again when older than 15 s. Absent: the plan's facts only. */
  remote?: {
    refresh(parentId: string): Promise<void>
    factsOf(child: HubChildRow): HubRemoteChildFacts | null
  }
}

export interface GitStats {
  ahead: number
  behind: number
  dirty: boolean
  diffstat: string
}

const MB = 1024 * 1024

/** ` (list_machines lists them)`: where the agent finds account ids, when a tool of this chat lists them. */
function accountsFrom(tool: HubMcpToolContext['accountsTool']): string {
  return tool ? ` (${tool} lists each agent's accounts)` : ''
}

function modelsFrom(tool: HubMcpToolContext['accountsTool']): string {
  return tool ? ` (${tool} lists the models)` : ''
}

export function buildHubMcpTools(ctx: HubMcpToolContext): McpTool[] {
  const stats = ctx.gitStats ?? childGitStats
  const conflictsOf = ctx.conflicts ?? childConflicts
  return [
    {
      name: START_CHILDREN_TOOL,
      description: [
        `Start 1 to ${HUB_MAX_TASKS_PER_BATCH} child chats, each an agent working on one task, by default in its own git`,
        "worktree off this chat's current commit (or baseRef). Each child gets its brief as its first message; it cannot",
        'see this chat, so the brief must stand on its own: the goal, the files, how to check the work, and what to',
        'report. In ask and plan modes the user approves the batch on a card first; in other modes the children start',
        'at once. A child never gets more access than this chat. The tool returns at once; use list_children to follow',
        `them. You merge their branches yourself with git. At most ${HUB_OPEN_CHILDREN_MAX} children may be open at once`,
        '(starting or open, not yet settled); list_children shows how many are open, and settle_children ends',
        'finished ones.',
        ...(ctx.machines ? ['machine names another machine from list_machines.'] : []),
      ].join('\n'),
      inputSchema: {
        type: 'object',
        properties: {
          tasks: {
            type: 'array',
            minItems: 1,
            maxItems: HUB_MAX_TASKS_PER_BATCH,
            items: {
              type: 'object',
              properties: {
                title: { type: 'string', description: 'A short name for the child, shown in the sidebar.' },
                brief: { type: 'string', description: "The child's first message: the whole task." },
                location: {
                  type: 'string',
                  enum: ['worktree', 'project'],
                  description:
                    'worktree (default): its own worktree and branch. project: this project folder, shared with ' +
                    'this chat and other children. Use project only when the child does not write there: it runs ' +
                    'in plan mode, only reads, or its brief tells it to work in a worktree of its own that already ' +
                    'exists. Two open project children in one folder, either above plan mode, are refused.',
                },
                baseRef: { type: 'string', description: "Commit or branch to start from. Default: this chat's HEAD." },
                branch: {
                  type: 'string',
                  description: 'A name for the branch; Switchboard adds a hub/ prefix and a suffix.',
                },
                agent: { type: 'string', description: 'claude, codex, opencode, ... Default: the agent of this chat.' },
                account: {
                  type: 'string',
                  description: ctx.machines
                    ? `A provider account id of the task's agent${accountsFrom(ctx.accountsTool)}. Default: the ` +
                      'account of this chat. With machine, an account id on that machine from list_machines; ' +
                      "default: that agent's first account there."
                    : `A provider account id of the task's agent${accountsFrom(ctx.accountsTool)}. Default: the ` +
                      'account of this chat.',
                },
                model: {
                  type: 'string',
                  description:
                    `A model id of that agent and account${modelsFrom(ctx.accountsTool)}. Default: this chat's ` +
                    "current model when the child uses this chat's agent and account, else the account's own " +
                    'default. An id the account does not list, or an older one of a family, still starts, with ' +
                    'a warning in the result.' +
                    (ctx.machines
                      ? ' Models are per account: with machine, pick an account that lists the model in list_machines.'
                      : ''),
                },
                mode: {
                  type: 'string',
                  enum: [...RUNTIME_MODES],
                  description: "At most this chat's own mode; a higher one is lowered to it.",
                },
                ...(ctx.machines
                  ? {
                      machine: {
                        type: 'string',
                        maxLength: 64,
                        description:
                          'A machine id from list_machines. Default: local, this machine. A child on another ' +
                          'machine works in a worktree there, off a commit a remote branch holds; the user ' +
                          'approves such a batch on a card in every mode.',
                      },
                    }
                  : {}),
              },
              required: ['title', 'brief'],
              additionalProperties: false,
            },
          },
        },
        required: ['tasks'],
        additionalProperties: false,
      },
      annotations: { title: 'Start child chats', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      async call(args) {
        const parent = ctx.parent()
        if (parent.mode === 'plan') {
          const reason = 'Plan mode does not start child chats.'
          ctx.publish({
            type: 'tool.denied',
            threadId: parent.threadId,
            toolName: START_CHILDREN_TOOL,
            reason,
            mode: 'plan',
          })
          return toolText(`${reason} Ask the user to leave plan mode first.`, true)
        }
        const parsed = parseHubTasks(args.tasks)
        if (!parsed.ok) return toolText(parsed.message, true)
        return ctx.starter.propose(parent, parsed.tasks)
      },
    },
    {
      name: LIST_CHILDREN_TOOL,
      description:
        "List this chat's child chats: phase, agent, account, branch, ahead and behind, uncommitted changes, " +
        'diffstat, tokens and cost of the last turn, memory and CPU of its agent, disk use, its own subagents ' +
        '(running, done, failed), its last update, the card it waits on (only the user can answer it), and ' +
        'conflicts: the files its branch conflicts on with this ' +
        "chat's HEAD and with each other child (null when git is older than 2.38). A child on another machine " +
        'names its machine. accounts lists the accounts move_child can move a child of this machine to.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { title: 'List child chats', readOnlyHint: true, openWorldHint: false },
      async call() {
        const parent = ctx.parent()
        const children = listHubChildren(parent.parentId)
        if (children.length === 0) return toolText(`This chat has no children (${hubOpenChildrenText(0)}).`)
        if (ctx.remote && children.some((c) => c.machineId)) {
          try {
            await ctx.remote.refresh(parent.parentId)
          } catch (err) {
            log.warn(`could not read the remote children of ${parent.parentId}`, err)
          }
        }
        const lastWake = lastHubWakes(parent.parentId)
        const worktrees = children.flatMap((c) => {
          const worktree = getConversationById(c.childId)?.worktree_path
          return worktree ? [{ childId: c.childId, title: c.title, worktree }] : []
        })
        let conflicts: Map<string, ChildConflict[] | null> | null = null
        try {
          conflicts = await conflictsOf(parent.parentId, parent.cwd, worktrees)
        } catch (err) {
          log.warn(`could not read the conflicts of the children of ${parent.parentId}`, err)
        }
        const rows = await Promise.all(
          children.map(async (c) => {
            const worktree = getConversationById(c.childId)?.worktree_path ?? null
            // The commit the child started from: a ref like HEAD~2 would resolve in the child's own worktree.
            const git = worktree && c.baseSha ? await stats(worktree, c.baseSha) : null
            const res = ctx.resources(c.childId)
            const turn = ctx.starter.lastTurnOf(c.childId)
            const disk = ctx.starter.diskUseOf(c.childId)
            const wake = lastWake.get(c.childId)
            // A child on another machine has no conversation here: its plan names the agent and machine.
            const remote = ctx.starter.remoteChildFacts(c)
            const there = ctx.remote?.factsOf(c) ?? null
            if (there) return remoteChildRow(c, remote, there, wake ?? null, conflicts?.get(c.childId) ?? null)
            return {
              childId: c.childId,
              title: c.title,
              phase: ctx.starter.waitingForSlot(c.childId) ? 'waiting for a run slot' : c.phase,
              agent: getConversationById(c.childId)?.agent_type ?? remote?.agent ?? null,
              ...(remote ? { machine: remote.machine } : {}),
              account: c.providerInstanceId,
              model: c.requestedModel,
              mode: c.grantedMode,
              location: c.location,
              branch: c.branch,
              base: c.baseRef,
              worktree,
              ...(git ?? {}),
              lastTurn: turn ? { contextTokens: turn.usedTokens ?? null, knownCostUsd: turn.costUsd ?? null } : null,
              resources: res
                ? { rssMb: Math.round(res.rssBytes / MB), cpuPct: res.cpuPct, processes: res.processes }
                : null,
              diskMb: disk === undefined ? null : Math.round(disk / MB),
              limit: getLimitResume(c.childId)?.state ?? null,
              nativeSubagents: ctx.subagents(c.childId),
              lastUpdate: wake ? { kind: wake.kind, summary: wake.summary } : null,
              waiting: waitingText(ctx.waiting?.(c.childId) ?? null),
              conflicts: conflicts?.get(c.childId) ?? null,
            }
          }),
        )
        const own = ctx.resources(parent.parentId)
        const total = rows.reduce((n, r) => n + (r.resources?.rssMb ?? 0), 0)
        // A child on another machine moves between accounts there only: this desktop's accounts are not for it.
        const localAgents = new Set(rows.filter((r) => r.agent && !('machine' in r)).map((r) => r.agent))
        const accounts =
          localAgents.size > 0
            ? listProviderInstances()
                .filter((i) => i.enabled && localAgents.has(i.agentType))
                .map((i) => ({ id: i.id, name: i.displayName, agent: i.agentType }))
            : []
        return toolText(
          JSON.stringify(
            {
              open: hubOpenChildrenText(children.filter((c) => isOpenChildPhase(c.phase)).length),
              children: rows,
              ...(accounts.length > 0 ? { accounts } : {}),
              resources: {
                childrenRssMb: total,
                ...(own ? { ownRssMb: Math.round(own.rssBytes / MB), ownCpuPct: own.cpuPct } : {}),
              },
            },
            null,
            2,
          ),
        )
      },
    },
    {
      name: READ_CHILD_TOOL,
      description: [
        "Read one of this chat's child chats: its messages with ids, its tool calls (a report_to_hub call whole, with",
        'its full report; other tool input and output shortened) and its own subagents. at: a tool call id or message',
        'id from an update; the window starts there. offset and limit page (default 20 messages, at most 200);',
        'nextOffset is where the next page starts. query searches the whole history. Without at or offset you get',
        'the newest messages. A Codex or ACP child keeps at most 32 KiB of a report; its summary is always whole.',
      ].join(' '),
      inputSchema: {
        type: 'object',
        properties: {
          childId: { type: 'string', description: 'The id list_children and the update show.' },
          at: { type: 'string', description: 'A tool call id or message id from an update.' },
          offset: { type: 'integer', minimum: 0, description: 'Absolute message index to start at.' },
          limit: { type: 'integer', minimum: 1, maximum: 200 },
          query: { type: 'string', description: 'Only messages that hold this text, case-insensitive.' },
        },
        required: ['childId'],
        additionalProperties: false,
      },
      annotations: { title: 'Read a child chat', readOnlyHint: true, openWorldHint: false },
      call: (args) => ctx.read(args),
    },
    {
      name: INTERRUPT_CHILD_TOOL,
      description: [
        "Stop one of this chat's child chats: its running turn, its auto-resume after a usage limit, its open cards",
        'and the messages waiting behind its turn, whose text comes back in the answer so you can send them again.',
        'Its worktree, branch and history stay, and a message from this chat starts it again. A child with no',
        'running turn is left as it is, and the call still succeeds.',
      ].join(' '),
      inputSchema: {
        type: 'object',
        properties: { childId: { type: 'string', description: 'The id list_children and the update show.' } },
        required: ['childId'],
        additionalProperties: false,
      },
      annotations: { title: 'Stop a child chat', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      async call(args) {
        const parent = ctx.parent()
        if (parent.mode === 'plan') {
          const reason = 'Plan mode does not stop child chats.'
          ctx.publish({
            type: 'tool.denied',
            threadId: parent.threadId,
            toolName: INTERRUPT_CHILD_TOOL,
            reason,
            mode: 'plan',
          })
          return toolText(`${reason} Ask the user to leave plan mode first.`, true)
        }
        if (typeof args.childId !== 'string' || !args.childId)
          return toolText('Give the childId list_children shows.', true)
        return ctx.interrupt(args.childId)
      },
    },
    {
      name: MOVE_CHILD_TOOL,
      description: [
        "Move one of this chat's child chats to another account of the same agent, at any time: a child a usage limit",
        'stopped goes on now instead of at the reset, and a working child moves to an account with more room. The',
        'target must be signed in, have usage left and a free run slot. The child keeps its mode, history and',
        'worktree. A child that runs a turn moves when that turn ends, so no work is lost, and the answer says so.',
        'A child a limit stopped moves at once even when it holds messages it has not read: they come with it.',
        'One move per limit while a child is limited. For another agent, interrupt the child and start a new one',
        'with a brief that points to its transcript.',
      ].join(' '),
      inputSchema: {
        type: 'object',
        properties: {
          childId: { type: 'string', description: 'The id list_children and the update show.' },
          providerInstanceId: { type: 'string', description: 'The account id to move to.' },
        },
        required: ['childId', 'providerInstanceId'],
        additionalProperties: false,
      },
      annotations: { title: 'Move a child chat', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      async call(args) {
        const parent = ctx.parent()
        if (parent.mode === 'plan') {
          const reason = 'Plan mode does not move child chats.'
          ctx.publish({
            type: 'tool.denied',
            threadId: parent.threadId,
            toolName: MOVE_CHILD_TOOL,
            reason,
            mode: 'plan',
          })
          return toolText(`${reason} Ask the user to leave plan mode first.`, true)
        }
        if (typeof args.childId !== 'string' || !args.childId)
          return toolText('Give the childId list_children shows.', true)
        if (typeof args.providerInstanceId !== 'string' || !args.providerInstanceId)
          return toolText('Give the providerInstanceId of the account to move to.', true)
        return ctx.move(args.childId, args.providerInstanceId)
      },
    },
    {
      name: SETTLE_CHILDREN_TOOL,
      description: [
        "End this chat's child chats once you have merged what you need: each child's session stops and it is",
        'archived, its dependency links go, and its worktree is removed when it is clean and its HEAD is in this',
        "chat's HEAD. A worktree with changes, untracked files or unmerged commits stays, and branches with commits",
        'stay; nothing is pushed. With no childIds it ends only the children that are finished, which means idle with',
        'a report as their newest update: one that is working, still starting, waiting on a usage limit, holding',
        'queued messages or an open card, or that has not reported yet, stays open and the reply names it and why.',
        'childIds ends exactly those children, working ones too. In ask mode the user approves',
        'it on a card first; in other modes it runs at once. The reply lists the worktrees removed and kept.',
      ].join(' '),
      inputSchema: {
        type: 'object',
        properties: {
          childIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'The children to end, as list_children shows them. Default: every finished child.',
          },
        },
        additionalProperties: false,
      },
      annotations: { title: 'Settle child chats', readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      async call(args) {
        const parent = ctx.parent()
        if (parent.mode === 'plan') {
          const reason = 'Plan mode does not settle child chats.'
          ctx.publish({
            type: 'tool.denied',
            threadId: parent.threadId,
            toolName: SETTLE_CHILDREN_TOOL,
            reason,
            mode: 'plan',
          })
          return toolText(`${reason} Ask the user to leave plan mode first.`, true)
        }
        const childIds = args.childIds
        if (childIds === undefined) return ctx.settle()
        if (!isStringList(childIds))
          return toolText('childIds must be a list of the child ids list_children shows.', true)
        return ctx.settle(childIds)
      },
    },
  ]
}

export interface ChildHubMcpToolContext {
  threadId: string
  runtimeMode(): RuntimeMode
  starter: Pick<HubStarter, 'ownDependencies'>
  /** Stores the report as a wake for the parent; the reply tells the child it went. */
  report(input: { status: HubReportStatus; summary: string }): Promise<McpToolResult>
}

/** The tools of an open child. */
export function buildChildHubMcpTools(ctx: ChildHubMcpToolContext): McpTool[] {
  return [
    {
      name: REPORT_TO_HUB_TOOL,
      description: [
        'Report to your parent chat. status: done (your work is finished), question (you need its answer) or blocked',
        '(you cannot go on). summary: a few short lines for your parent: what you did or need, and what is left.',
        'report: your full report. It stays in your own transcript; your parent reads it with read_child. Your parent',
        'gets the summary as an update when it is idle; each call is its own update, so call it once per result.',
      ].join(' '),
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', description: `One of ${HUB_REPORT_STATUSES.join(', ')}.` },
          summary: { type: 'string', description: 'A few short lines.' },
          report: { type: 'string', description: 'Your full report, as long as it needs to be.' },
        },
        required: ['status', 'summary'],
        additionalProperties: false,
      },
      annotations: {
        title: 'Report to the parent chat',
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      async call(args) {
        const status = hubReportStatus(args.status)
        if (!status) return toolText(`status is one of ${HUB_REPORT_STATUSES.join(', ')}.`, true)
        if (typeof args.summary !== 'string' || !args.summary.trim()) return toolText('Give a summary.', true)
        if (args.report !== undefined && typeof args.report !== 'string') return toolText('report is text.', true)
        return ctx.report({ status, summary: args.summary.trim() })
      },
    },
    {
      name: OWN_DEPENDENCIES_TOOL,
      description:
        "Replace this worktree's linked dependency folders (node_modules linked to the main checkout) with your own " +
        'copy. Call it before you install, remove, update or rebuild packages; a change through a link reaches the ' +
        'main checkout and every other chat, and stops this chat.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { title: 'Own dependencies', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      async call() {
        if (ctx.runtimeMode() === 'plan') return toolText('Plan mode does not change dependency folders.', true)
        return ctx.starter.ownDependencies(ctx.threadId)
      },
    },
  ]
}

export async function childGitStats(cwd: string, base: string): Promise<GitStats | null> {
  const git = async (args: string[]) => (await execFileP('git', ['-C', cwd, ...args], { maxBuffer: 8 * MB })).stdout
  try {
    const [counts, status, shortstat] = await Promise.all([
      git(['rev-list', '--left-right', '--count', `${base}...HEAD`]),
      git(['status', '--porcelain']),
      git(['diff', '--shortstat', base]),
    ])
    const [behind = 0, ahead = 0] = counts.trim().split(/\s+/).map(Number)
    return { ahead, behind, dirty: status.trim() !== '', diffstat: shortstat.trim() || 'no changes' }
  } catch (err) {
    log.warn(`could not read git state of ${cwd}`, err)
    return null
  }
}

/** A `list_children` row of a child on another machine, from that machine's last view. */
function remoteChildRow(
  c: HubChildRow,
  plan: { agent: string; machine: string } | null,
  there: HubRemoteChildFacts,
  wake: { kind: string; summary: string } | null,
  conflicts: ChildConflict[] | null,
) {
  const s = there.state
  const age = there.ageMs === null ? null : Math.round(there.ageMs / 1000)
  return {
    childId: c.childId,
    title: c.title,
    // A start that failed or a settle there shows before the desktop row learns of it.
    phase: s?.waitingForSlot
      ? `waiting for a run slot on ${there.machine}`
      : s && isOpenChildPhase(c.phase) && !isOpenChildPhase(s.phase)
        ? s.phase
        : c.phase,
    ...(s ? { state: s.state } : {}),
    agent: plan?.agent ?? null,
    machine: there.machine,
    machineStatus: there.stopping
      ? `stopping on ${there.machine}`
      : there.connected
        ? 'connected'
        : `not connected${age === null ? '' : s ? `, this view is ${age} s old` : `, last seen ${age} s ago`}`,
    ...(age !== null && there.connected ? { viewAgeSec: age } : {}),
    account: s?.account ?? c.providerInstanceId,
    model: s?.model ?? c.requestedModel,
    mode: s?.mode ?? c.grantedMode,
    location: c.location,
    branch: s?.branch ?? c.branch,
    base: c.baseRef,
    worktree: s?.worktree ?? null,
    ...(s?.git ?? {}),
    lastTurn: s?.lastTurn ? { contextTokens: s.lastTurn.usedTokens, knownCostUsd: s.lastTurn.costUsd } : null,
    resources: s?.resources ?? null,
    diskMb: s?.diskMb ?? null,
    lastActivityAt: s?.lastActivityAt ? new Date(s.lastActivityAt).toISOString() : null,
    limit: s && s.limit !== 'none' ? s.limit : null,
    nativeSubagents: s?.nativeSubagents ?? { running: 0, done: 0, failed: 0 },
    lastUpdate: wake ? { kind: wake.kind, summary: wake.summary } : (s?.lastWake ?? null),
    conflicts,
  }
}
