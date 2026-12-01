import { describe, expect, it } from 'vitest'
import { createMigratedDb } from './helpers/test-db'
import { buildChildHubMcpTools, buildHubMcpTools, type HubMcpToolContext } from '../../src/main/mcp/hub-tools'
import type { HubReportStatus } from '../../src/shared/hub'

const parent = () => ({
  threadId: 'agent_parent',
  parentId: 'agent_parent',
  projectPath: '/repo',
  cwd: '/repo',
  mode: 'auto' as const,
  agent: 'claude-code' as const,
  instanceId: 'claude-code-default',
})

function startSchema(ctx: Partial<HubMcpToolContext>) {
  const tool = buildHubMcpTools({ starter: {}, parent, ...ctx } as unknown as HubMcpToolContext)[0]!
  const props = (
    tool.inputSchema as {
      properties: { tasks: { items: { properties: Record<string, { description?: string }> } } }
    }
  ).properties.tasks.items.properties
  return { description: tool.description, props }
}

describe('start_children descriptions', () => {
  it('states the open cap and when location project is safe', () => {
    const { description, props } = startSchema({})
    expect(description).toContain('At most 12 children may be open at once')
    expect(props.location!.description).toContain('plan mode')
    expect(props.location!.description).toContain('worktree of its own that already exists')
  })

  it('names the tool that lists accounts and models, when the chat has one', () => {
    expect(startSchema({}).props.model!.description).not.toContain('list_')
    const bridge = startSchema({ accountsTool: 'list_agents' }).props
    expect(bridge.account!.description).toContain("list_agents lists each agent's accounts")
    expect(bridge.model!.description).toContain('list_agents lists the models')
    expect(bridge.model!.description).toContain("this chat's current model")
    expect(startSchema({ machines: true, accountsTool: 'list_machines' }).props.model!.description).toContain(
      'list_machines',
    )
  })
})

describe('report_to_hub statuses', () => {
  it('reads the words agents use for done, blocked and question', async () => {
    createMigratedDb()
    const got: HubReportStatus[] = []
    const report = buildChildHubMcpTools({
      threadId: 'agent_child',
      runtimeMode: () => 'auto',
      starter: {},
      report: async ({ status }: { status: HubReportStatus }) => {
        got.push(status)
        return { content: [{ type: 'text', text: 'ok' }] }
      },
    } as never).find((t) => t.name === 'report_to_hub')!
    for (const status of ['Completed', 'finished', 'success', 'failed', 'stuck', 'needs_input', 'ask', 'done'])
      expect((await report.call({ status, summary: 's' })).isError).toBeFalsy()
    expect(got).toEqual(['done', 'done', 'done', 'blocked', 'blocked', 'question', 'question', 'done'])
    const bad = await report.call({ status: 'maybe', summary: 's' })
    expect(bad.isError).toBe(true)
  })
})
