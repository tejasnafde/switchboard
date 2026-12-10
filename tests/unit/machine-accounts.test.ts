import { describe, expect, it, vi } from 'vitest'
import { AppChannels } from '../../src/shared/ipc-channels'
import { modelsCacheKeyFor, setSettingOn } from '../../src/renderer/services/machine-accounts'

describe('modelsCacheKeyFor', () => {
  it("keeps this Mac's key unchanged", () => {
    expect(modelsCacheKeyFor('local', 'claude-code', 'claude-code-default')).toBe(
      'models.dynamic.claude-code.claude-code-default',
    )
    expect(modelsCacheKeyFor(undefined, 'codex', null)).toBe('models.dynamic.codex')
  })

  it('gives a remote machine its own key for the same account id', () => {
    expect(modelsCacheKeyFor('vm-1', 'claude-code', 'claude-code-default')).toBe(
      'models.dynamic.@vm-1.claude-code.claude-code-default',
    )
  })
})

describe('setSettingOn', () => {
  it("writes this Mac's setting locally", async () => {
    const invokeOn = vi.fn()
    const localSet = vi.fn(async () => undefined)
    await setSettingOn(invokeOn, localSet, 'local', 'k', 'v')
    expect(localSet).toHaveBeenCalledWith('k', 'v')
    expect(invokeOn).not.toHaveBeenCalled()
  })

  it("writes a remote chat's setting on that machine only", async () => {
    const invokeOn = vi.fn(async () => undefined)
    const localSet = vi.fn()
    await setSettingOn(invokeOn, localSet, 'vm-1', 'k', 'v')
    expect(invokeOn).toHaveBeenCalledWith('vm-1', AppChannels.SETTINGS_SET, 'k', 'v')
    expect(localSet).not.toHaveBeenCalled()
  })
})
