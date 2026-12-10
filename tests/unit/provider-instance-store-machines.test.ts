import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ProviderInstanceChannels } from '../../src/shared/ipc-channels'

const localList = vi.fn()
const localUpsert = vi.fn()
const localUsage = vi.fn()
const invokeOn = vi.fn()

vi.stubGlobal('window', {
  api: {
    providerInstances: { list: localList, upsert: localUpsert, usage: localUsage },
    routing: { invokeOn },
  },
})

const { useProviderInstanceStore, accountsFor, EMPTY_ACCOUNTS } =
  await import('../../src/renderer/stores/provider-instance-store')

function account(id: string, displayName: string, updatedAt = 1) {
  return {
    id,
    agentType: 'claude-code',
    displayName,
    enabled: true,
    updatedAt,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  useProviderInstanceStore.setState({ machines: {} })
})

describe('provider instance store keyed by machine', () => {
  it('reads a remote machine through the router and never touches the local list', async () => {
    invokeOn.mockResolvedValue([account('vm-acct', 'VM account')])
    await useProviderInstanceStore.getState().refresh('vm-1')
    expect(invokeOn).toHaveBeenCalledWith('vm-1', ProviderInstanceChannels.LIST)
    expect(localList).not.toHaveBeenCalled()
    const state = useProviderInstanceStore.getState()
    expect(accountsFor(state, 'vm-1').instances.map((i) => i.id)).toEqual(['vm-acct'])
    expect(accountsFor(state, 'local')).toBe(EMPTY_ACCOUNTS)
  })

  it('keeps each machine apart', async () => {
    localList.mockResolvedValue([account('claude-code-default', 'Mac default')])
    invokeOn.mockResolvedValue([account('claude-code-default', 'VM default')])
    await useProviderInstanceStore.getState().refresh()
    await useProviderInstanceStore.getState().refresh('vm-1')
    const state = useProviderInstanceStore.getState()
    expect(accountsFor(state).instances[0].displayName).toBe('Mac default')
    expect(accountsFor(state, 'vm-1').instances[0].displayName).toBe('VM default')
  })

  it('shows the error for a disconnected machine instead of local accounts', async () => {
    localList.mockResolvedValue([account('local-acct', 'Mac')])
    await useProviderInstanceStore.getState().refresh()
    invokeOn.mockRejectedValue(new Error('machine not connected: vm-2'))
    await useProviderInstanceStore.getState().refresh('vm-2')
    const vm = accountsFor(useProviderInstanceStore.getState(), 'vm-2')
    expect(vm.instances).toEqual([])
    expect(vm.loaded).toBe(false)
    expect(vm.error).toMatch(/machine not connected/)
  })

  it('writes to the owning machine and refreshes that machine only', async () => {
    invokeOn.mockImplementation(async (_m: string, channel: string) =>
      channel === ProviderInstanceChannels.UPSERT ? account('new', 'New') : [account('new', 'New')],
    )
    await useProviderInstanceStore
      .getState()
      .upsert({ agentType: 'claude-code', displayName: 'New', authMode: 'oauth_dir' } as never, 'vm-1')
    expect(invokeOn).toHaveBeenCalledWith('vm-1', ProviderInstanceChannels.UPSERT, expect.anything())
    expect(invokeOn).toHaveBeenCalledWith('vm-1', ProviderInstanceChannels.LIST)
    expect(localUpsert).not.toHaveBeenCalled()
    expect(localList).not.toHaveBeenCalled()
  })

  it('keeps usage readings per machine for the same instance id', async () => {
    localUsage.mockResolvedValue({ instanceId: 'claude-code-default', status: 'ok', plan: 'mac' })
    invokeOn.mockResolvedValue({ instanceId: 'claude-code-default', status: 'ok', plan: 'vm' })
    await useProviderInstanceStore.getState().loadUsage('claude-code-default')
    await useProviderInstanceStore.getState().loadUsage('claude-code-default', undefined, 'vm-1')
    const state = useProviderInstanceStore.getState()
    expect(accountsFor(state).usages['claude-code-default'].plan).toBe('mac')
    expect(accountsFor(state, 'vm-1').usages['claude-code-default'].plan).toBe('vm')
    expect(invokeOn).toHaveBeenCalledWith('vm-1', ProviderInstanceChannels.USAGE, 'claude-code-default', undefined)
  })

  it('turns a failed remote usage read into an error reading', async () => {
    invokeOn.mockRejectedValue(new Error('offline'))
    const reading = await useProviderInstanceStore.getState().usage('x', undefined, 'vm-1')
    expect(reading.status).toBe('error')
    expect(reading.message).toBe('offline')
  })
})
