/**
 * The sidebar machine chip's rules: options with an icon per machine kind,
 * a removed machine reading as All, and which rows pass.
 */
import { describe, expect, it } from 'vitest'
import {
  ALL_MACHINES,
  effectiveMachineFilter,
  machineFilterOptions,
  machineIconKind,
  machineShown,
} from '../../src/renderer/components/sidebar/machine-filter'
import { buildMachineList } from '../../src/renderer/components/sidebar/machine-list'
import type { Machine } from '@shared/machines'

const remote = (id: string, transportKind: Machine['transportKind'], sortOrder: number): Machine => ({
  id,
  name: `demo-vm-${id}`,
  sshAlias: id,
  sshHost: '10.0.0.4',
  sshUser: 'dev',
  sshPort: 22,
  sortOrder,
  createdAt: 0,
  updatedAt: 0,
  transportKind,
})

const nodes = buildMachineList([remote('b', 'gcloud-iap', 1), remote('a', 'ssh', 0), remote('c', 'peer', 2)], {
  localName: 'This Mac',
  connections: { a: 'connected' },
})

describe('machineFilterOptions', () => {
  it('lists All machines, then this computer, then remotes in sidebar order with their kind', () => {
    expect(machineFilterOptions(nodes)).toEqual([
      { value: 'all', label: 'All machines', icon: 'all' },
      { value: 'local', label: 'This Mac', icon: 'local' },
      { value: 'a', label: 'demo-vm-a', icon: 'ssh', hint: 'SSH' },
      { value: 'b', label: 'demo-vm-b', icon: 'gcloud-iap', hint: 'IAP' },
      { value: 'c', label: 'demo-vm-c', icon: 'peer', hint: 'Laptop' },
    ])
  })

  it('reads a remote with no transport kind as ssh', () => {
    expect(machineIconKind({ kind: 'remote' })).toBe('ssh')
  })
})

describe('effectiveMachineFilter', () => {
  it('keeps a listed machine and reads a removed one as All', () => {
    expect(effectiveMachineFilter('a', nodes)).toBe('a')
    expect(effectiveMachineFilter('local', nodes)).toBe('local')
    expect(effectiveMachineFilter('gone', nodes)).toBe(ALL_MACHINES)
    expect(effectiveMachineFilter(ALL_MACHINES, nodes)).toBe(ALL_MACHINES)
  })
})

describe('machineShown', () => {
  it('passes every row for All, and only that machine otherwise', () => {
    expect(machineShown(ALL_MACHINES, 'a')).toBe(true)
    expect(machineShown(ALL_MACHINES, undefined)).toBe(true)
    expect(machineShown('a', 'a')).toBe(true)
    expect(machineShown('a', 'b')).toBe(false)
    expect(machineShown('local', undefined)).toBe(true)
    expect(machineShown('local', 'local')).toBe(true)
    expect(machineShown('local', 'a')).toBe(false)
  })
})
