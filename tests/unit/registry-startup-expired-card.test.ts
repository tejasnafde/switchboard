/**
 * A restart with an approval card that expired while Switchboard was closed,
 * with `hub_children` on: the constructor closes the card, which publishes
 * `request.closed`, and that event reads the hub fields. It must not run before
 * they exist (it threw "reading 'parentOfOpenChild'" and the registry never
 * finished starting).
 */
import { tmpdir } from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import './helpers/registry-session-mocks'

vi.mock('../../src/main/db/provider-instances', () => ({
  resolveProviderInstance: (agentType: string, id?: string) => ({
    id: id ?? `${agentType}-default`,
    agentType,
    displayName: id ?? `${agentType}-default`,
    enabled: true,
    env: {},
    oauthDir: null,
  }),
  getProviderInstanceFull: () => null,
  listOauthDirsForAgent: () => [],
}))

vi.mock('../../src/main/db/database', () => ({
  recordThreadSession: () => {},
  recordConversationSegment: () => {},
  updateConversationSessionId: () => {},
  saveMessageIfAbsent: () => true,
  getConversationById: (id: string) => ({ id, project_path: tmpdir(), worktree_path: null }),
  getConversationTitle: () => null,
  resolveRootThreadId: (id: string) => id,
  getSetting: (key: string) => (key === 'labs.hub_children' ? 'true' : null),
  isConversationArchived: () => false,
  openChildParentId: () => null,
  threadFamilyIds: (id: string) => [id],
  listHubChildren: () => [],
  lastHubWakes: () => new Map(),
  getHubChild: () => null,
  listPendingHubWakes: () => [],
  listParentsWithPendingHubWakes: () => [],
  getHubParent: () => null,
  getLimitResume: () => null,
}))

import { ProviderRegistry } from '../../src/main/provider/provider-registry'
import { memoryApprovalCardStore } from '../../src/shared/agent-approval-cards'
import type { AgentWritePlan } from '../../src/main/mcp/agent-approvals'
import type { BackendHost } from '../../src/main/backend/host'
import type { ProviderAdapter } from '../../src/main/provider/types'

const host: BackendHost = { handle: () => {}, on: () => {}, emit: () => {}, invoke: async () => undefined } as never

describe('registry startup with an expired approval card', () => {
  it('closes the card without reading hub fields before they exist', () => {
    const store = memoryApprovalCardStore<AgentWritePlan>()
    store.putCard({
      requestId: 'sbmcp_1_expired',
      chatId: 'chat1',
      threadId: 'chat1',
      toolName: 'create_pull_request',
      detail: 'Open a pull request',
      hostWrite: null,
      plan: {} as AgentWritePlan,
      openedAt: 0,
    })
    new ProviderRegistry(host, new Map<never, ProviderAdapter>(), undefined, undefined, null, store)
    expect(store.loadCards()).toEqual([])
  })
})
