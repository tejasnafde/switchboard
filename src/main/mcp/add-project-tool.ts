/**
 * `add_project`: the agent asks to add a folder on this machine to the
 * sidebar as a project, because the user wants to work there.
 *
 * It shows files to every connected client, so it takes a card in every mode,
 * full access included, and plan mode refuses it. The card shows the resolved
 * folder. At the approval the path the agent gave is resolved again: a link
 * or folder that now leads somewhere else is refused, so what is added is
 * what the user read.
 *
 * It only adds. The chat keeps its own folder, child chats still start in
 * their parent's project, and the bridge's allowlist is the owner's: a folder
 * an old allowlist entry still names is refused, since adding it would open
 * it to the bridge again. The bridge has its own tool list, without this one.
 */
import { ADD_PROJECT_CARD_TOOL, addProjectDetail } from '@shared/agent-add-project'
import { queuedToolText, type ApprovalCardClose } from '@shared/agent-approval-cards'
import type { RuntimeEvent, RuntimeMode } from '@shared/provider-events'
import { basename } from 'node:path'
import { getProjects, listBridgeProjectPolicies } from '../db/database'
import { createMainLogger } from '../logger'
import { addProjectFolder, lookUpProjectFolder, type KnownProject } from '../projects/project-folder'
import { decidePermission, denialMessage } from '../provider/policy'
import type { AgentApprovalBroker } from './agent-approvals'
import { toolText, type McpTool, type McpToolResult } from './mcp-session'

const log = createMainLogger('mcp:add-project')

export const ADD_PROJECT_TOOL = 'add_project'

const NAME_MAX_LENGTH = 80

/** The add as its approval card stores it. */
export interface AddProjectPlan {
  kind: 'add-project'
  /** The path as the agent gave it, resolved again at the approval. */
  asked: string
  /** The resolved folder the card showed. */
  path: string
  name: string
}

export function isAddProjectPlan(plan: { kind: string }): plan is AddProjectPlan {
  return plan.kind === 'add-project'
}

export interface AddProjectToolContext {
  threadId: string
  /** The root conversation id. */
  chatId: string
  runtimeMode(): RuntimeMode
  publish(event: RuntimeEvent): void
  approvals: Pick<AgentApprovalBroker, 'open'>
}

export const ADD_PROJECT_DESCRIPTION = [
  'Add a folder on the machine this chat runs on to Switchboard as a project, when the user wants one there.',
  'Pass "path", the full path of an existing folder, and optionally "name" (default: the folder name).',
  'The user approves every add on a card. A folder that is already a project is returned as it is, with no card.',
  'It only adds: it gives you no access to the folder, lets no chat start there and does not open it to the bridge.',
  'It cannot remove, rename or change a project. Refused in plan mode, and for a disk, a home folder or a system folder.',
].join('\n')

export function buildAddProjectTool(ctx: AddProjectToolContext): McpTool[] {
  return [
    {
      name: ADD_PROJECT_TOOL,
      description: ADD_PROJECT_DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'The full path of the folder.' },
          name: {
            type: 'string',
            description: `The project name in the sidebar, at most ${NAME_MAX_LENGTH} characters.`,
          },
        },
        required: ['path'],
        additionalProperties: false,
      },
      annotations: { title: 'Add a project', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      async call(args) {
        const refusedByMode = refusePlan(ctx)
        if (refusedByMode) return refusedByMode
        const name = projectName(args.name)
        if (name !== null && typeof name !== 'string') return toolText(name.refusal, true)
        const found = await lookUp(args.path)
        if (found.kind === 'refused') return toolText(found.error, true)
        if (found.kind === 'existing') return alreadyProject(found.project)
        const plan: AddProjectPlan = {
          kind: 'add-project',
          asked: String(args.path),
          path: found.path,
          name: name ?? basename(found.path),
        }
        const opened = ctx.approvals.open({
          threadId: ctx.threadId,
          chatId: ctx.chatId,
          toolName: ADD_PROJECT_CARD_TOOL,
          detail: addProjectDetail(plan.path, plan.name),
          plan,
        })
        return opened.ok ? toolText(queuedToolText(opened.requestId)) : toolText(opened.message, true)
      },
    },
  ]
}

/** Add the folder the user approved. The mode and the path may have changed while the card was open. */
export async function runAddProjectPlan(
  ctx: Pick<AddProjectToolContext, 'threadId' | 'runtimeMode' | 'publish'> & {
    /** Tells every client to read the project list again. */
    changed(): void
  },
  plan: AddProjectPlan,
): Promise<McpToolResult> {
  const refusedByMode = refusePlan(ctx)
  if (refusedByMode) return refusedByMode
  const found = await lookUp(plan.asked)
  if (found.kind === 'refused') return toolText(`${found.error} No project was added.`, true)
  if (found.kind === 'existing') return alreadyProject(found.project)
  if (found.path !== plan.path) {
    log.warn('refused an approved project: its path leads to another folder now')
    return toolText('That path leads to another folder now than the card showed. No project was added.', true)
  }
  const added = await addProjectFolder(plan.path, plan.name)
  if (!added.ok) return toolText(`${added.error}. No project was added.`, true)
  log.info(`agent added a project after approval: ${added.path}`)
  ctx.changed()
  return toolText(`Added the project "${added.name}".\nFolder: ${added.path}`)
}

/** What the agent is told about a card that closed with no add. */
export function addProjectClosedText(
  plan: AddProjectPlan,
  kind: Exclude<ApprovalCardClose['kind'], 'approve'>,
): string {
  const why = {
    deny: 'The user declined to add this folder as a project. Ask them what they want instead of trying again.',
    withdrawn: 'You withdrew the card.',
    expired: 'Nobody answered the card within 7 days, so it closed.',
    stopped: 'The chat was stopped before the user answered.',
  }[kind]
  return `${why} No project was added.\nFolder: ${plan.path}`
}

/** `lookUpProjectFolder`, also refusing a folder the bridge's allowlist still names. */
async function lookUp(path: unknown): ReturnType<typeof lookUpProjectFolder> {
  const found = await lookUpProjectFolder(path, getProjects())
  if (found.kind !== 'new' || !listBridgeProjectPolicies().some((p) => p.canonical_local_root === found.path))
    return found
  return {
    kind: 'refused',
    error: `"${found.path}" is still on the bridge allowlist, so only the user can add it, in the sidebar.`,
  }
}

function alreadyProject(project: KnownProject): McpToolResult {
  return toolText(`This folder is already the project "${project.name}".\nFolder: ${project.path}`)
}

/** The name to store, null when none was given, or why it cannot be used. */
function projectName(value: unknown): string | null | { refusal: string } {
  if (value === undefined || value === null) return null
  const name =
    typeof value === 'string'
      ? value
          .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
          .replace(/\s+/g, ' ')
          .trim()
      : ''
  if (!/[\p{L}\p{N}]/u.test(name)) return { refusal: 'A project name needs a letter or a number in it.' }
  if ([...name].length > NAME_MAX_LENGTH) return { refusal: `A project name is at most ${NAME_MAX_LENGTH} characters.` }
  return name
}

function refusePlan(ctx: Pick<AddProjectToolContext, 'threadId' | 'runtimeMode' | 'publish'>): McpToolResult | null {
  const mode = ctx.runtimeMode()
  if (decidePermission(mode, ADD_PROJECT_CARD_TOOL) !== 'deny') return null
  const reason = denialMessage(mode, ADD_PROJECT_CARD_TOOL)
  ctx.publish({ type: 'tool.denied', threadId: ctx.threadId, toolName: ADD_PROJECT_CARD_TOOL, reason, mode })
  return toolText(`${reason} No project was added.`, true)
}
