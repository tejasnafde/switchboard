import { describe, expect, it } from 'vitest'
import { HOST_KIND, hostCan, hostCapable } from '../../src/renderer/services/host-capabilities'

describe('host capabilities', () => {
  it('lets the desktop do everything and the browser none of the local things', () => {
    for (const cap of ['localMachine', 'terminal', 'ide', 'desktopApp', 'machineAdmin'] as const) {
      expect(hostCapable('desktop', cap)).toBe(true)
      expect(hostCapable('web', cap)).toBe(false)
    }
  })

  it('reads as the desktop outside a web build', () => {
    expect(HOST_KIND).toBe('desktop')
    expect(hostCan('terminal')).toBe(true)
  })
})
