export type LocalOs = 'mac' | 'windows' | 'linux'

/** The OS this code runs on: the renderer reads navigator.platform, main and tests read process.platform. */
export function localOs(): LocalOs {
  const g = globalThis as { navigator?: { platform?: string }; process?: { platform?: string } }
  const nav = g.navigator?.platform
  if (nav) return /^mac/i.test(nav) ? 'mac' : /^win/i.test(nav) ? 'windows' : 'linux'
  const platform = g.process?.platform
  return platform === 'darwin' ? 'mac' : platform === 'win32' ? 'windows' : 'linux'
}

/** The sidebar and chat details name for the local machine. */
export function localMachineLabel(os: LocalOs = localOs()): string {
  if (os === 'mac') return 'This Mac'
  if (os === 'windows') return 'This PC'
  return 'This computer'
}
