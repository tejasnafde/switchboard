/**
 * High-CPU alert for a machine: the rule each backend (desktop and headless
 * server) applies to its own host's CPU, sampled once a minute. One alert when
 * the CPU stays at or above the threshold for `samples` samples in a row, then
 * quiet until a sample drops below the threshold and it climbs back.
 */

export const MACHINE_CPU_ALERT_ENABLED_SETTING = 'machines.cpuAlert.enabled'
export const MACHINE_CPU_ALERT_THRESHOLD_SETTING = 'machines.cpuAlert.thresholdPct'
export const MACHINE_CPU_ALERT_DEFAULT_THRESHOLD = 85
export const MACHINE_CPU_ALERT_SAMPLES = 5
export const MACHINE_CPU_SAMPLE_INTERVAL_MS = 60_000
export const MACHINE_CPU_THRESHOLD_CHOICES = [70, 75, 80, 85, 90, 95] as const

/** Default on: only a stored 'false' turns it off. */
export function cpuAlertEnabled(raw: string | null | undefined): boolean {
  return raw !== 'false'
}

/** A stored threshold from 1 to 100, else the default. */
export function parseCpuThreshold(raw: string | null | undefined): number {
  const n = Number(raw)
  if (raw == null || raw === '' || !Number.isFinite(n) || n < 1 || n > 100) return MACHINE_CPU_ALERT_DEFAULT_THRESHOLD
  return Math.round(n)
}

export interface CpuAlertState {
  /** Samples in a row at or above the threshold. */
  above: number
  /** An alert went out and the CPU has not dropped below since. */
  alerted: boolean
}

export const INITIAL_CPU_ALERT_STATE: CpuAlertState = { above: 0, alerted: false }

export function stepCpuAlert(
  state: CpuAlertState,
  cpuPct: number,
  opts: { thresholdPct: number; samples?: number },
): { state: CpuAlertState; fire: boolean } {
  const samples = opts.samples ?? MACHINE_CPU_ALERT_SAMPLES
  if (cpuPct < opts.thresholdPct) return { state: INITIAL_CPU_ALERT_STATE, fire: false }
  const above = state.above + 1
  if (state.alerted || above < samples) return { state: { above, alerted: state.alerted }, fire: false }
  return { state: { above, alerted: true }, fire: true }
}

/** `machines:cpu-high`, emitted by the backend whose host is busy. */
export interface MachineCpuHighEvent {
  /** The last sample, whole-machine CPU in percent (0 to 100). */
  cpuPct: number
  thresholdPct: number
  /** How long it has stayed above, in minutes. */
  minutes: number
}

export function cpuHighText(machineName: string, event: MachineCpuHighEvent): { title: string; body: string } {
  return {
    title: `High CPU on ${machineName}`,
    body: `${Math.round(event.cpuPct)}% for ${event.minutes} minutes (alert at ${event.thresholdPct}%).`,
  }
}
