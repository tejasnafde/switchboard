import { describe, it, expect } from 'vitest'
import { machineScopeOptions } from '../../src/renderer/components/settings/machine-scope'

describe('machineScopeOptions', () => {
  it('lists this Mac first, then only the connected remotes', () => {
    const remotes = [
      { id: 'a', name: 'vm-a' },
      { id: 'b', name: 'vm-b' },
    ]
    expect(machineScopeOptions('This Mac', remotes, { a: 'connected', b: 'offline' })).toEqual([
      { value: 'local', label: 'This Mac' },
      { value: 'a', label: 'vm-a' },
    ])
  })
})
