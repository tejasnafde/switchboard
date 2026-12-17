import { describe, expect, it } from 'vitest'
import type { AnchoredMachineInput, AnchoredProjectMemberInput, ProjectIdentity } from '@shared/project-anchor'
import type { Project } from '@shared/types'
import { runOnOptions, runOnTarget, showRunOn } from '@shared/run-on-machine'
import { runOnInputs } from '../../src/renderer/services/run-on-machine'

const git = (key: string): ProjectIdentity => ({ canonicalKey: key, originKey: key, anchorId: null, isGit: true })
const plain: ProjectIdentity = { canonicalKey: null, originKey: null, anchorId: null, isGit: false }

const local: AnchoredMachineInput = {
  machineId: 'local',
  machineLabel: 'This Mac',
  isLocal: true,
  alwaysOn: true,
  status: 'connected',
}
const vm: AnchoredMachineInput = { machineId: 'vm', machineLabel: 'demo-vm-1', alwaysOn: true, status: 'connected' }
const laptop: AnchoredMachineInput = { machineId: 'lap', machineLabel: 'Laptop', alwaysOn: false, status: 'offline' }
const server: AnchoredMachineInput = { machineId: 'srv', machineLabel: 'Server', alwaysOn: true, status: 'offline' }

function member(machineId: string, projectPath: string, identity: ProjectIdentity | null): AnchoredProjectMemberInput {
  return { machineId, projectPath, name: projectPath.split('/').pop()!, identity }
}

const everywhere = () => true

describe('runOnOptions', () => {
  it('lists every machine holding the same repo, this desktop first', () => {
    const options = runOnOptions(
      { machineId: 'vm', projectPath: '/srv/acme' },
      [local, vm],
      [
        member('vm', '/srv/acme', git('github.com/acme/app')),
        member('local', '/Users/me/acme', git('github.com/acme/app')),
      ],
      [],
      everywhere,
    )
    expect(options).toEqual([
      { machineId: 'local', label: 'This Mac', projectPath: '/Users/me/acme', disabledReason: null },
      { machineId: 'vm', label: 'demo-vm-1', projectPath: '/srv/acme', disabledReason: null },
    ])
    expect(showRunOn(options)).toBe(true)
  })

  it('shows offline holders disabled: a laptop as asleep, a server as offline', () => {
    const options = runOnOptions(
      { machineId: 'local', projectPath: '/a' },
      [local, laptop, server],
      [member('local', '/a', git('x/y/z')), member('lap', '/b', git('x/y/z')), member('srv', '/c', git('x/y/z'))],
      [],
      everywhere,
    )
    expect(options.map((o) => [o.machineId, o.disabledReason])).toEqual([
      ['local', null],
      ['lap', 'Asleep'],
      ['srv', 'Offline'],
    ])
  })

  it('says connecting while a holder is still connecting', () => {
    const options = runOnOptions(
      { machineId: 'local', projectPath: '/a' },
      [local, { ...vm, status: 'connecting' }],
      [member('local', '/a', git('x/y/z')), member('vm', '/b', git('x/y/z'))],
      [],
      everywhere,
    )
    expect(options[1].disabledReason).toBe('Connecting')
  })

  it('offers a clone on a connected machine without the repo, only for a git project with a remote', () => {
    const options = runOnOptions(
      { machineId: 'local', projectPath: '/a' },
      [local, vm, server],
      [member('local', '/a', git('x/y/z'))],
      [],
      everywhere,
    )
    expect(options).toEqual([
      { machineId: 'local', label: 'This Mac', projectPath: '/a', disabledReason: null },
      { machineId: 'vm', label: 'demo-vm-1', projectPath: null, disabledReason: null },
    ])
  })

  it('offers no clone where the machine cannot clone, nor for a folder without a remote', () => {
    expect(
      runOnOptions(
        { machineId: 'local', projectPath: '/a' },
        [local, vm],
        [member('local', '/a', git('x/y/z'))],
        [],
        () => false,
      ),
    ).toHaveLength(1)
    expect(
      runOnOptions(
        { machineId: 'local', projectPath: '/a' },
        [local, vm],
        [member('local', '/a', plain)],
        [],
        everywhere,
      ),
    ).toHaveLength(1)
    expect(
      showRunOn(
        runOnOptions(
          { machineId: 'local', projectPath: '/a' },
          [local, vm],
          [member('local', '/a', null)],
          [],
          everywhere,
        ),
      ),
    ).toBe(false)
  })

  it('never offers a clone onto this desktop', () => {
    const options = runOnOptions(
      { machineId: 'vm', projectPath: '/b' },
      [local, vm],
      [member('vm', '/b', git('x/y/z'))],
      [],
      everywhere,
    )
    expect(options.map((o) => o.machineId)).toEqual(['vm'])
  })

  it('groups manually linked folders without a remote', () => {
    const links = [
      { machineId: 'local', projectPath: '/notes', anchorId: 'anchor-1', linkKind: 'manual' as const, updatedAt: 1 },
      { machineId: 'vm', projectPath: '/home/notes', anchorId: 'anchor-1', linkKind: 'manual' as const, updatedAt: 1 },
    ]
    const options = runOnOptions(
      { machineId: 'local', projectPath: '/notes' },
      [local, vm],
      [member('local', '/notes', plain), member('vm', '/home/notes', plain)],
      links,
      everywhere,
    )
    expect(options.map((o) => o.projectPath)).toEqual(['/notes', '/home/notes'])
  })

  it('keeps the selected folder when one machine holds two clones of the repo', () => {
    const options = runOnOptions(
      { machineId: 'local', projectPath: '/second' },
      [local, vm],
      [
        member('local', '/first', git('x/y/z')),
        member('local', '/second', git('x/y/z')),
        member('vm', '/b', git('x/y/z')),
      ],
      [],
      everywhere,
    )
    expect(options.map((o) => o.projectPath)).toEqual(['/second', '/b'])
  })

  it('returns nothing when the selected project is not listed', () => {
    expect(runOnOptions({ machineId: 'local', projectPath: '/gone' }, [local], [], [], everywhere)).toEqual([])
  })
})

describe('runOnInputs', () => {
  const project = (path: string): Project =>
    ({ path, name: path.slice(1), sessions: [], identity: git('x/y/z') }) as Project

  it('puts this desktop first and reads a connected remote live, another from its snapshot', () => {
    const { machines, members } = runOnInputs(
      [project('/a')],
      {
        remotes: [
          { id: 'vm', name: 'demo-vm-1', alwaysOnOverride: null, reportedAlwaysOn: null },
          { id: 'lap', name: 'Laptop', alwaysOnOverride: null, reportedAlwaysOn: false },
        ],
        connections: { vm: 'connected' },
        projects: { vm: [project('/b')], lap: [project('/stale')] },
        snapshots: {
          lap: { syncedAt: 1, projects: [{ path: '/c', name: 'c', sessions: [], identity: git('x/y/z') }] },
        },
      },
      'This Mac',
    )
    expect(machines.map((m) => [m.machineId, m.status, m.alwaysOn])).toEqual([
      ['local', 'connected', true],
      ['vm', 'connected', true],
      ['lap', 'offline', false],
    ])
    expect(members.map((m) => `${m.machineId}:${m.projectPath}`)).toEqual(['local:/a', 'vm:/b', 'lap:/c'])
    const options = runOnOptions({ machineId: 'local', projectPath: '/a' }, machines, members, [], everywhere)
    expect(options.map((o) => [o.machineId, o.disabledReason])).toEqual([
      ['local', null],
      ['vm', null],
      ['lap', 'Asleep'],
    ])
  })
})

describe('runOnInputs, a connected machine still loading', () => {
  it('lists none of its snapshot projects, which the project chip could not open', () => {
    const { members } = runOnInputs(
      [],
      {
        remotes: [{ id: 'vm', name: 'demo-vm-1', alwaysOnOverride: null, reportedAlwaysOn: null }],
        connections: { vm: 'connected' },
        projects: {},
        snapshots: { vm: { syncedAt: 1, projects: [{ path: '/old', name: 'old', sessions: [] }] } },
      },
      'This Mac',
    )
    expect(members).toEqual([])
  })
})

describe('runOnTarget', () => {
  it('names the kind of machine only', () => {
    expect(runOnTarget('local', undefined)).toBe('local')
    expect(runOnTarget('m-1', 'peer')).toBe('laptop')
    expect(runOnTarget('m-2', 'ssh')).toBe('ssh')
    expect(runOnTarget('m-3', 'gcloud-iap')).toBe('iap')
    expect(runOnTarget('m-4', undefined)).toBeNull()
  })
})
