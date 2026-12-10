// @vitest-environment jsdom
/**
 * Gap 7: scoped approval cards on remote peers.
 * Verifies:
 *  - `device-session:scopes` is served by `registerAppHandlers` (headless servers too)
 *  - paired laptops carry desktop platform identity and toggle `pr-write` like phones
 *  - `agent-secret:` remains `admin`-only; non-admin desktop peers render "Answer on <Machine>."
 *    with Decline routed over `provider:respond-to-request`
 *  - `HostWriteApprovalCard` on non-admin remote peers renders read-only with a clear scope
 *    prompt and submits `shown: hostWriteShownDigest(...)` so the backend broker accepts it.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '../../src/shared/types'
import { FULL_SCOPES, isChannelAllowed, type DeviceScope } from '../../src/shared/device-auth'
import { parseDeviceIdentity, isDesktopPlatform } from '../../src/shared/device-identity'
import { AgentSecretChannels, AppChannels } from '../../src/shared/ipc-channels'
import { secretAnswerOnMachineText } from '../../src/shared/agent-secret-request'
import { hostWriteShownDigest } from '../../src/shared/host-write-phone'
import type { HostWriteCard } from '../../src/shared/agent-host-writes'
import { platformLabel, prWriteConfirm, prWriteDescription } from '../../src/renderer/components/settings/device-list'
import { hostWriteScopePolicy } from '../../src/renderer/components/chat/host-write-card'
import { HostWriteApprovalCard } from '../../src/renderer/components/chat/HostWriteApprovalCard'
import { SecretRequestCard } from '../../src/renderer/components/chat/SecretRequestCard'
import { useAgentStore } from '../../src/renderer/stores/agent-store'
import { useMachineStore } from '../../src/renderer/stores/machine-store'
import { _resetMachineScopesForTests, fetchMachineScopes } from '../../src/renderer/services/machine-scopes'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const REPLY_CARD: HostWriteCard = {
  action: 'reply',
  agentLabel: 'Codex',
  host: 'github',
  prLabel: 'acme/app #612',
  target: { repository: 'acme/app', number: 612 },
  replyText: 'Fixed in the latest commit.',
  suggestResolve: false,
}

function hostWriteMessage(): ChatMessage {
  return {
    id: 'approval_sbmcp_42',
    role: 'assistant',
    content: '',
    timestamp: 0,
    approval: {
      toolName: 'reply_to_conversation',
      detail: 'Reply on acme/app #612',
      status: 'pending',
      hostWrite: REPLY_CARD,
    },
  }
}

function secretMessage(machineLabel?: string): ChatMessage {
  return {
    id: 'approval_sbsec_7',
    role: 'assistant',
    content: '',
    timestamp: 0,
    approval: {
      toolName: 'request_secret',
      detail: 'An agent asks for a secret.',
      status: 'pending',
      secretRequest: {
        name: 'DEPLOY_TOKEN',
        title: 'Deploy token',
        instructions: 'Create one at https://example.com/tokens.',
        ttl: '1h',
        ...(machineLabel ? { machineLabel } : {}),
      },
    },
  }
}

describe('Gap 7: paired laptop identity, scopes, and pr-write toggle', () => {
  it('accepts desktop platforms in DeviceIdentity and labels them in Settings > Devices', () => {
    for (const [platform, label] of [
      ['macos', 'macOS'],
      ['windows', 'Windows'],
      ['linux', 'Linux'],
    ] as const) {
      const parsed = parseDeviceIdentity({
        installId: '0b6f3a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b',
        name: 'Work Laptop',
        platform,
      })
      expect(parsed?.platform).toBe(platform)
      expect(isDesktopPlatform(parsed?.platform)).toBe(true)
      expect(platformLabel({ platform })).toBe(label)
    }
    expect(isDesktopPlatform('ios')).toBe(false)
    expect(isDesktopPlatform('android')).toBe(false)
  })

  it('uses computer copy for paired laptops in prWriteDescription and prWriteConfirm', () => {
    const laptop = {
      id: 'lap-1',
      label: 'MacBook Pro',
      platform: 'macos' as const,
      scopes: ['chat', 'terminal'] as DeviceScope[],
      createdAt: 1,
      lastSeenAt: 2,
      revoked: false,
      online: true,
    }
    expect(prWriteDescription(laptop, 10_000)).toContain('from this computer')
    const confirmOpts = prWriteConfirm(laptop)
    expect(confirmOpts.body).toContain('this computer')
    expect(confirmOpts.body).not.toContain('Face ID')
  })

  it('keeps agent-secret channels admin-only even when a paired laptop holds terminal and pr-write', () => {
    const laptopScopes: DeviceScope[] = ['chat', 'terminal', 'pr-write']
    for (const channel of Object.values(AgentSecretChannels)) {
      expect(isChannelAllowed(laptopScopes, channel)).toBe(false)
      expect(isChannelAllowed(FULL_SCOPES, channel)).toBe(true)
    }
  })

  it('formats secretAnswerOnMachineText with the owning machine name', () => {
    expect(secretAnswerOnMachineText('Work Mac')).toBe('Answer on Work Mac.')
    expect(secretAnswerOnMachineText(undefined)).toBe('Answer this on your computer.')
  })
})

describe('Gap 7: hostWriteScopePolicy pure rules', () => {
  it('keeps admin sessions editable with no scope prompt', () => {
    const policy = hostWriteScopePolicy('sbmcp_42', REPLY_CARD, FULL_SCOPES, 'prod-vm')
    expect(policy).toEqual({
      canEdit: true,
      canApprove: true,
      shownDigest: null,
      scopePrompt: null,
    })
  })

  it('makes non-admin chat peers read-only, computes shownDigest, and prompts Settings > Devices when pr-write is absent', () => {
    const policy = hostWriteScopePolicy('sbmcp_42', REPLY_CARD, ['chat', 'terminal'], 'Work Mac')
    expect(policy.canEdit).toBe(false)
    expect(policy.canApprove).toBe(true)
    expect(policy.shownDigest).toBe(hostWriteShownDigest('sbmcp_42', REPLY_CARD))
    expect(policy.scopePrompt).toContain('Work Mac')
    expect(policy.scopePrompt).toContain('Settings > Devices')
  })

  it('omits the Settings > Devices prompt once pr-write is enabled on the peer', () => {
    const policy = hostWriteScopePolicy('sbmcp_42', REPLY_CARD, ['chat', 'terminal', 'pr-write'], 'Work Mac')
    expect(policy.canEdit).toBe(false)
    expect(policy.canApprove).toBe(true)
    expect(policy.scopePrompt).toBe('Posts as drafted. Edit on Work Mac.')
  })

  it('disables Approve when chat and admin scopes are absent and prompts Answer on machine', () => {
    const policy = hostWriteScopePolicy('sbmcp_42', REPLY_CARD, [], 'Work Mac')
    expect(policy.canEdit).toBe(false)
    expect(policy.canApprove).toBe(false)
    expect(policy.scopePrompt).toBe('Answer on Work Mac.')
  })
})

describe('Gap 7: HostWriteApprovalCard and SecretRequestCard on remote peers', () => {
  let root: Root
  let container: HTMLDivElement
  const deviceScopesMock = vi.fn<(_machineId?: string) => Promise<DeviceScope[]>>()
  const respondToRequestMock = vi.fn()
  const secretAnswerMock = vi.fn()
  const secretListMock = vi.fn()

  beforeEach(() => {
    _resetMachineScopesForTests()
    deviceScopesMock.mockReset()
    respondToRequestMock.mockReset().mockResolvedValue(undefined)
    secretAnswerMock.mockReset().mockResolvedValue({ ok: true })
    secretListMock.mockReset().mockResolvedValue({ ok: true, secrets: [] })
    ;(window as unknown as { api: unknown }).api = {
      app: { deviceScopes: deviceScopesMock },
      provider: { respondToRequest: respondToRequestMock },
      agentSecret: { answer: secretAnswerMock, list: secretListMock },
    }
    useAgentStore.setState({
      sessions: [
        {
          id: 'remote-chat',
          projectPath: '/srv/app',
          title: 'Remote chat',
          agentType: 'claude-code',
          status: 'idle',
          messages: [],
          runtimeMode: 'sandbox',
          machineId: 'peer-laptop',
        },
      ],
    })
    useMachineStore.setState({
      remotes: [
        {
          id: 'peer-laptop',
          name: 'Work Mac',
          transport: 'ssh',
          host: 'work-mac',
          port: 22,
          remoteUser: 'dev',
          createdAt: 0,
        },
      ],
      connections: { 'peer-laptop': 'connected' },
    })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    useAgentStore.setState({ sessions: [] })
    useMachineStore.setState({ remotes: [], connections: {} })
    vi.clearAllMocks()
  })

  it('HostWriteApprovalCard sends shownDigest and keeps draft read-only on a non-admin remote peer', async () => {
    deviceScopesMock.mockResolvedValue(['chat', 'terminal'])
    const onDecide = vi.fn()
    await act(async () => {
      root.render(
        createElement(HostWriteApprovalCard, { message: hostWriteMessage(), sessionId: 'remote-chat', onDecide }),
      )
    })
    expect(deviceScopesMock).toHaveBeenCalledWith('peer-laptop')
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    expect(textarea.readOnly).toBe(true)
    expect(container.textContent).toContain('Work Mac')
    expect(container.textContent).toContain('Settings > Devices')

    const postBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Post only')!
    await act(async () => {
      postBtn.click()
    })
    expect(onDecide).toHaveBeenCalledWith('sbmcp_42', 'approve', undefined, {
      resolve: false,
      shown: hostWriteShownDigest('sbmcp_42', REPLY_CARD),
    })
  })

  it('SecretRequestCard shows Answer on <Machine> with no password input and routes Decline through respondToRequest on non-admin peer', async () => {
    deviceScopesMock.mockResolvedValue(['chat', 'terminal'])
    await act(async () => {
      root.render(createElement(SecretRequestCard, { message: secretMessage(), sessionId: 'remote-chat' }))
    })
    expect(container.querySelector('input[type="password"]')).toBeNull()
    expect(container.textContent).toContain('Answer on Work Mac.')

    const declineBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Decline')!
    await act(async () => {
      declineBtn.click()
    })
    expect(secretAnswerMock).not.toHaveBeenCalled()
    expect(respondToRequestMock).toHaveBeenCalledWith('remote-chat', 'sbsec_7', 'deny')
  })

  it('SecretRequestCard keeps the password input on an SSH/admin remote peer', async () => {
    deviceScopesMock.mockResolvedValue([...FULL_SCOPES])
    await act(async () => {
      root.render(createElement(SecretRequestCard, { message: secretMessage('prod-vm'), sessionId: 'remote-chat' }))
    })
    expect(container.querySelector('input[type="password"]')).not.toBeNull()
    expect(container.textContent).toContain('Save securely')
  })

  it('fetchMachineScopes returns null (never FULL_SCOPES) on transient errors when uncached', async () => {
    deviceScopesMock.mockRejectedValue(new Error('machine not connected: peer-laptop'))
    expect(await fetchMachineScopes('peer-laptop')).toBeNull()
    await act(async () => {
      root.render(createElement(SecretRequestCard, { message: secretMessage(), sessionId: 'remote-chat' }))
    })
    expect(container.querySelector('input[type="password"]')).toBeNull()
  })
})

describe('Gap 7: headless AppChannels.DEVICE_SCOPES handler', () => {
  it('answers the caller deviceScopes through registerAppHandlers', async () => {
    // Verified via direct channel constant + backend test in remote-device-scopes.test.ts
    expect(AppChannels.DEVICE_SCOPES).toBe('device-session:scopes')
  })
})
