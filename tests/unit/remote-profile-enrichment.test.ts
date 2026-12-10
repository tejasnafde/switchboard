import { describe, expect, it, vi } from 'vitest'
import { ProviderInstanceChannels } from '../../src/shared/ipc-channels'
import { legacyRemoteProfile } from '../../src/preload/remote-profile'

function fakeInvokeOn(remote: unknown[] | Error, localDir: string | null = '.claude-work') {
  return vi.fn(async (machineId: string, channel: string) => {
    if (machineId === 'local') {
      if (channel === ProviderInstanceChannels.RESOLVE_OAUTH_DIR) return localDir
      if (channel === ProviderInstanceChannels.LIST)
        return [{ id: 'mac-work', agentType: 'claude-code', displayName: 'Work' }]
    }
    if (channel === ProviderInstanceChannels.LIST) {
      if (remote instanceof Error) throw remote
      return remote
    }
    throw new Error(`unexpected ${machineId} ${channel}`)
  })
}

describe('legacyRemoteProfile', () => {
  it('is nothing for a local call', async () => {
    const invokeOn = fakeInvokeOn([])
    expect(await legacyRemoteProfile(invokeOn, 'local', 'claude-code', 'mac-work')).toBeNull()
    expect(invokeOn).not.toHaveBeenCalled()
  })

  it('is nothing when the remote machine owns the account: it resolves its own credentials', async () => {
    const invokeOn = fakeInvokeOn([{ id: 'vm-acct', agentType: 'claude-code', displayName: 'VM' }])
    expect(await legacyRemoteProfile(invokeOn, 'vm-1', 'claude-code', 'vm-acct')).toBeNull()
    expect(invokeOn).not.toHaveBeenCalledWith('local', expect.anything(), expect.anything(), expect.anything())
  })

  it('is nothing with no account picked: the remote uses its own default', async () => {
    const invokeOn = fakeInvokeOn([])
    expect(await legacyRemoteProfile(invokeOn, 'vm-1', 'claude-code', undefined)).toBeNull()
  })

  it('forwards the local config-dir name for a desktop profile the remote does not know', async () => {
    const invokeOn = fakeInvokeOn([{ id: 'vm-acct', agentType: 'claude-code', displayName: 'VM' }])
    expect(await legacyRemoteProfile(invokeOn, 'vm-1', 'claude-code', 'mac-work')).toEqual({
      configDir: '.claude-work',
      displayName: 'Work',
    })
  })

  it('treats an id the remote holds for another agent as not owned', async () => {
    const invokeOn = fakeInvokeOn([{ id: 'mac-work', agentType: 'codex', displayName: 'VM codex' }])
    expect(await legacyRemoteProfile(invokeOn, 'vm-1', 'claude-code', 'mac-work')).toMatchObject({
      configDir: '.claude-work',
    })
  })

  // A shared id (every `*-default`) would otherwise run the chat from this
  // Mac's login dir name; the remote keeps a chat's stored forwarded dir.
  it('forwards nothing when the remote list cannot be read', async () => {
    const invokeOn = fakeInvokeOn(new Error('timeout'))
    expect(await legacyRemoteProfile(invokeOn, 'vm-1', 'claude-code', 'mac-work')).toBeNull()
  })
})
