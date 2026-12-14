/**
 * What the surface the renderer runs in can do. The desktop app can do all of
 * it; the browser build (`apps/web`, built with `--mode web`) has no local
 * backend, no PTY, no embedded IDE, no native dialogs and no app window or
 * updater of its own. UI checks one of these names instead of asking "am I in
 * a browser". The machines still refuse what a web session's scope does not
 * allow; this only keeps the UI from offering it.
 */
export type HostCapability =
  /** A backend on this computer: the sidebar's own machine node, open folder, import. */
  | 'localMachine'
  /** Shell terminals (the drawer, launch configs, terminal pills). */
  | 'terminal'
  /** The embedded VS Code workbench. */
  | 'ide'
  /** The installed app itself: its window, updates, feature tour, usage counts and log triage. */
  | 'desktopApp'
  /** Pairing phones, laptops and machines, and the settings that belong to this computer. */
  | 'machineAdmin'

export type HostKind = 'desktop' | 'web'

const WEB_CAPABILITIES: ReadonlySet<HostCapability> = new Set()

export function hostCapable(host: HostKind, capability: HostCapability): boolean {
  return host === 'desktop' || WEB_CAPABILITIES.has(capability)
}

export const HOST_KIND: HostKind = import.meta.env.MODE === 'web' ? 'web' : 'desktop'

/** The one check UI code uses. */
export function hostCan(capability: HostCapability): boolean {
  return hostCapable(HOST_KIND, capability)
}

/** Translucent needs macOS window vibrancy: the Mac desktop app only. */
export function canTranslucent(): boolean {
  return hostCan('desktopApp') && /Mac/i.test(navigator.platform ?? '')
}
