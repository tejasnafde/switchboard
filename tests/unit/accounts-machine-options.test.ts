import { describe, expect, it } from 'vitest'
import { accountMachineOptions } from '../../src/renderer/components/settings/accounts-machine'

const remotes = [
  { id: 'vm-1', name: 'Build VM' },
  { id: 'vm-2', name: 'GPU VM' },
]

describe('accountMachineOptions', () => {
  it('lists this Mac and only the connected remotes', () => {
    expect(accountMachineOptions(remotes, { 'vm-1': 'connected', 'vm-2': 'offline' })).toEqual([
      { value: 'local', label: 'This Mac' },
      { value: 'vm-1', label: 'Build VM' },
    ])
  })

  it('keeps a chosen remote that dropped, marked offline, instead of switching to this Mac', () => {
    expect(accountMachineOptions(remotes, { 'vm-1': 'error' }, 'vm-1')).toEqual([
      { value: 'local', label: 'This Mac' },
      { value: 'vm-1', label: 'Build VM (offline)' },
    ])
  })
})
