export const PRODUCT_NAME = 'Switchboard'

interface NamedApp {
  getPath(name: 'userData'): string
  setPath(name: 'userData', path: string): void
  setName(name: string): void
}

/**
 * Windows shows app.name in the menu and the About dialog, and app.name comes
 * from package.json's lowercase `name`. Rename it there, but keep the
 * userData folder the default name derived, so no user data moves. macOS and
 * Linux keep the old name: their safeStorage keychain entry is keyed by it.
 */
export function applyProductName(app: NamedApp, platform: NodeJS.Platform): void {
  if (platform !== 'win32') return
  const userData = app.getPath('userData')
  app.setName(PRODUCT_NAME)
  app.setPath('userData', userData)
}

/** Hide, Hide Others and Show All are macOS menu roles; on Windows, Win+H is voice typing. */
export function windowVisibilityRoles(platform: NodeJS.Platform): Electron.MenuItemConstructorOptions[] {
  if (platform !== 'darwin') return []
  return [{ role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }]
}
