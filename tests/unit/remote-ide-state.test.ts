import { describe, it, expect } from 'vitest'
import { remoteIdeState } from '../../src/renderer/components/ide/remote-ide-state'

describe('remoteIdeState', () => {
  const base = { machineName: 'vm-1', tunnelled: true, connected: true, idePort: null }
  it('opens the forwarded port', () => {
    expect(remoteIdeState({ ...base, idePort: 4100 })).toEqual({ kind: 'ready', port: 4100 })
  })
  it('waits while an SSH machine is still connecting', () => {
    expect(remoteIdeState({ ...base, connected: false })).toEqual({
      kind: 'waiting',
      label: 'Waiting for vm-1 to connect…',
    })
  })
  it('says why a connected machine has no editor instead of waiting forever', () => {
    expect(remoteIdeState(base)).toMatchObject({
      kind: 'unavailable',
      message: expect.stringContaining('did not start'),
    })
  })
  it('says the editor needs SSH for a machine without a tunnel (a paired laptop)', () => {
    expect(remoteIdeState({ ...base, tunnelled: false })).toMatchObject({
      kind: 'unavailable',
      message: expect.stringContaining('connected over SSH'),
    })
  })
})
