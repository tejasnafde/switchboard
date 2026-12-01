import { describe, expect, it } from 'vitest'
import { localMachineLabel } from '../../src/shared/local-os'

describe('localMachineLabel', () => {
  it('names the local machine for each OS', () => {
    expect(localMachineLabel('mac')).toBe('This Mac')
    expect(localMachineLabel('windows')).toBe('This PC')
    expect(localMachineLabel('linux')).toBe('This computer')
  })
})
