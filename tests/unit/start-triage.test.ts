import { beforeEach, describe, expect, it, vi } from 'vitest'
import { startTriage } from '../../src/renderer/services/start-triage'
import { useAgentStore } from '../../src/renderer/stores/agent-store'
import type { TriagePrepared } from '../../src/shared/triage'

const prepared: TriagePrepared = {
  projectPath: '/data/triage/s1',
  sessionDir: '/data/triage/s1',
  contextPath: '/data/triage/s1/context.md',
  playbookPath: '/data/triage/s1/triage-playbook.md',
  prompt: 'Read the playbook',
  title: 'Triage an issue',
  runtimeMode: 'sandbox',
}

type Step = 'createConversation' | 'setConversationRuntimeMode' | 'startSession' | 'submitUserTurn'

function installApi(failAt?: Step, opts: { refuse?: boolean } = {}) {
  const fail = (step: Step) => async () => {
    if (step === failAt) throw new Error(`${step} failed`)
    return undefined
  }
  const api = {
    app: {
      prepareTriage: vi.fn(async () => prepared),
      createConversation: vi.fn(fail('createConversation')),
      setConversationRuntimeMode: vi.fn(fail('setConversationRuntimeMode')),
    },
    provider: {
      startSession: vi.fn(async () => {
        await fail('startSession')()
        return { runtimeMode: 'sandbox' }
      }),
      submitUserTurn: vi.fn(async () => {
        await fail('submitUserTurn')()
        return opts.refuse ? { accepted: false, reason: 'refused' } : { accepted: true }
      }),
    },
  }
  ;(globalThis as { window?: unknown }).window = { api, dispatchEvent: vi.fn() }
  return api
}

const status = () => useAgentStore.getState().sessions[0]?.status

describe('startTriage', () => {
  beforeEach(() => {
    useAgentStore.setState({ sessions: [], activeSessionId: null })
  })

  it('starts the chat in the prepared session folder, in Supervised mode', async () => {
    const api = installApi()
    await startTriage()
    expect(api.provider.startSession).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: prepared.sessionDir, runtimeMode: 'sandbox' }),
    )
    expect(status()).toBe('running')
  })

  it.each<Step>(['createConversation', 'setConversationRuntimeMode', 'startSession', 'submitUserTurn'])(
    'marks the chat as errored, not running, when %s throws',
    async (step) => {
      installApi(step)
      await expect(startTriage()).rejects.toThrow(`${step} failed`)
      expect(status()).toBe('error')
    },
  )

  it('marks the chat as errored when the first turn is refused', async () => {
    installApi(undefined, { refuse: true })
    await expect(startTriage()).rejects.toThrow('refused')
    expect(status()).toBe('error')
  })
})
