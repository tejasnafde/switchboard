/** Pure rules for Settings > Devices > Phones on remote machines. */
import type { PhoneInterface, RemotePhoneStatus } from '@shared/remote-phone'

/** Combobox value for "Tailscale only". */
export const TAILSCALE_ONLY = '__tailscale__'

/** "Tailscale only", then each non-Tailscale interface by name, once. */
export function extraInterfaceOptions(available: readonly PhoneInterface[]): Array<{ value: string; label: string }> {
  const seen = new Set<string>()
  const options = [{ value: TAILSCALE_ONLY, label: 'Tailscale only' }]
  for (const a of available) {
    if (a.kind === 'tailscale' || seen.has(a.iface)) continue
    seen.add(a.iface)
    options.push({ value: a.iface, label: `Also ${a.iface} (${a.address})` })
  }
  return options
}

/** One line under the switch: where phones can dial, or why they cannot. */
export function listenerSummary(status: RemotePhoneStatus): { ok: boolean; text: string } {
  if (!status.config.enabled) return { ok: true, text: 'Off. Phones reach this machine only through this computer.' }
  if (status.listening.length === 0) return { ok: false, text: `Not listening: ${status.reason ?? 'starting'}` }
  const where = status.listening.map((l) => `${l.address}:${status.config.port}`).join(', ')
  return { ok: true, text: `Phones can connect at ${where} over TLS.` }
}

/** An older server has no such channel: say what fixes it. Anything else is shown as it is. */
export function statusErrorCopy(machineName: string, err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  if (message.includes('no handler')) {
    return `${machineName} runs an older Switchboard server. Reconnect it to update, then pair a phone.`
  }
  return `Could not reach ${machineName}: ${message}`
}
