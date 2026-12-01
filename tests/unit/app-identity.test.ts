import { describe, expect, it } from 'vitest'
import { applyProductName, windowVisibilityRoles } from '../../src/main/app-identity'

function fakeApp() {
  const state = { name: 'switchboard', userData: '' }
  const app = {
    getPath: () => state.userData || `C:\\Users\\u\\AppData\\Roaming\\${state.name}`,
    setPath: (_: 'userData', path: string) => {
      state.userData = path
    },
    setName: (name: string) => {
      state.name = name
    },
  }
  return { app, state }
}

describe('applyProductName', () => {
  it('renames the app on Windows and keeps the userData folder', () => {
    const { app, state } = fakeApp()
    const before = app.getPath('userData')
    applyProductName(app, 'win32')
    expect(state.name).toBe('Switchboard')
    expect(app.getPath('userData')).toBe(before)
  })

  it('changes nothing on macOS and Linux', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const { app, state } = fakeApp()
      applyProductName(app, platform)
      expect(state).toEqual({ name: 'switchboard', userData: '' })
    }
  })
})

describe('windowVisibilityRoles', () => {
  it('lists Hide, Hide Others and Show All only on macOS', () => {
    expect(windowVisibilityRoles('darwin').map((i) => i.role ?? i.type)).toEqual([
      'hide',
      'hideOthers',
      'unhide',
      'separator',
    ])
    expect(windowVisibilityRoles('win32')).toEqual([])
    expect(windowVisibilityRoles('linux')).toEqual([])
  })
})
