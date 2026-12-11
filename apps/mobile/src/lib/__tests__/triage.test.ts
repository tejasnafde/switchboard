import { TRIAGE_CAPABILITY } from '@shared/triage'
import { parseTriagePrepared, triageChatRequest, triageMachines } from '../triage'

const prepared = {
  projectPath: '/data/triage',
  sessionDir: '/data/triage/2026-12-10T09-30-00-000Z',
  contextPath: '/data/triage/2026-12-10T09-30-00-000Z/context.md',
  playbookPath: '/data/triage/2026-12-10T09-30-00-000Z/triage-playbook.md',
  prompt: 'I want to triage a problem with Switchboard.',
  title: 'Triage an issue',
  runtimeMode: 'sandbox',
}

describe('triageMachines', () => {
  const configs = [
    { id: 'a', label: 'demo-vm-1' },
    { id: 'b', label: 'laptop' },
    { id: 'c', label: 'server' },
  ]

  it('lists only connected machines that advertise triage_issue_v1', () => {
    const status = { a: 'connected', b: 'connected', c: 'connecting' } as const
    const supports = (id: string, capability: string) => capability === TRIAGE_CAPABILITY && id !== 'b'
    expect(triageMachines(configs, status, supports)).toEqual([{ id: 'a', label: 'demo-vm-1' }])
  })

  it('lists nothing when the capability is unknown or absent', () => {
    const status = { a: 'connected', b: 'connected', c: 'connected' } as const
    expect(triageMachines(configs, status, () => undefined)).toEqual([])
    expect(triageMachines(configs, status, () => false)).toEqual([])
  })
})

describe('parseTriagePrepared', () => {
  it('accepts the backend answer', () => {
    expect(parseTriagePrepared(prepared)).toEqual(prepared)
  })

  it('refuses an answer without a project or a prompt', () => {
    expect(() => parseTriagePrepared({ ...prepared, projectPath: '' })).toThrow()
    expect(() => parseTriagePrepared({ ...prepared, prompt: 42 })).toThrow()
    expect(() => parseTriagePrepared(null)).toThrow()
  })

  it('falls back to Supervised for an unknown runtime mode', () => {
    expect(parseTriagePrepared({ ...prepared, runtimeMode: 'yolo' }).runtimeMode).toBe('sandbox')
  })
})

describe('triageChatRequest', () => {
  it('starts a Claude chat in the triage project with the prompt, in the prepared mode', () => {
    const request = triageChatRequest(parseTriagePrepared(prepared), {
      connectionId: 'a',
      threadId: 'mob-1',
      creationId: 'triage-1',
    })
    expect(request).toEqual({
      creationId: 'triage-1',
      machineId: 'a',
      projectPath: '/data/triage',
      projectName: 'Triage an issue',
      conversation: { id: 'mob-1', agentType: 'claude-code' },
      provider: { kind: 'claude', runtimeMode: 'sandbox' },
      firstMessage: 'I want to triage a problem with Switchboard.',
    })
  })
})

describe('triage on the agent the machine remembers', () => {
  it('starts on the agent, account and model the backend answers', () => {
    const answer = { ...prepared, agent: { agentType: 'codex', instanceId: 'work-codex', model: 'gpt-5' } }
    const parsed = parseTriagePrepared(answer)
    expect(parsed.agent).toEqual({ agentType: 'codex', instanceId: 'work-codex', model: 'gpt-5' })
    const request = triageChatRequest(parsed, { connectionId: 'a', threadId: 'mob-1', creationId: 'triage-1' })
    expect(request.conversation).toEqual({ id: 'mob-1', agentType: 'codex' })
    expect(request.provider).toEqual({
      kind: 'codex',
      instanceId: 'work-codex',
      model: 'gpt-5',
      runtimeMode: 'sandbox',
    })
  })

  it('starts on Claude when the answer names no agent or an unknown one', () => {
    expect(parseTriagePrepared(prepared).agent).toBeUndefined()
    expect(parseTriagePrepared({ ...prepared, agent: { agentType: 'fridge' } }).agent).toBeUndefined()
  })
})
