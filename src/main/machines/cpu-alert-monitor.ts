/**
 * Watches this backend's own host CPU once a minute and raises one alert when
 * it stays high (rules in shared/machine-cpu-alert.ts). The desktop and the
 * headless server each run one, so every machine watches itself: the alert is
 * a push to the phones registered with this backend and a `machines:cpu-high`
 * event, which the desktop renderer turns into a notification naming the
 * machine it came from.
 */
import {
  INITIAL_CPU_ALERT_STATE,
  MACHINE_CPU_ALERT_ENABLED_SETTING,
  MACHINE_CPU_ALERT_SAMPLES,
  MACHINE_CPU_ALERT_THRESHOLD_SETTING,
  MACHINE_CPU_SAMPLE_INTERVAL_MS,
  cpuAlertEnabled,
  cpuHighText,
  parseCpuThreshold,
  stepCpuAlert,
  type CpuAlertState,
  type MachineCpuHighEvent,
} from '@shared/machine-cpu-alert'
import { MachineChannels } from '@shared/ipc-channels'
import { hostCpuPercent, hostCpuTimes, type HostCpuTimes } from '../hub/hub-measure'
import { createMainLogger } from '../logger'

const log = createMainLogger('machines:cpu-alert')

export interface MachineCpuMonitorDeps {
  readTimes?: () => HostCpuTimes
  settings: () => { enabled: boolean; thresholdPct: number }
  onAlert: (event: MachineCpuHighEvent) => void
  samples?: number
  intervalMs?: number
}

export class MachineCpuMonitor {
  private timer: ReturnType<typeof setInterval> | null = null
  private prev: HostCpuTimes | null = null
  private state: CpuAlertState = INITIAL_CPU_ALERT_STATE

  constructor(private readonly deps: MachineCpuMonitorDeps) {}

  start(): void {
    if (this.timer) return
    this.prev = (this.deps.readTimes ?? hostCpuTimes)()
    this.timer = setInterval(() => {
      try {
        this.tick()
      } catch (err) {
        log.warn('cpu sample failed', err)
      }
    }, this.deps.intervalMs ?? MACHINE_CPU_SAMPLE_INTERVAL_MS)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** One sample: the CPU since the previous one. */
  tick(): void {
    const next = (this.deps.readTimes ?? hostCpuTimes)()
    const prev = this.prev
    this.prev = next
    if (!prev) return
    const cpuPct = hostCpuPercent(prev, next)
    if (cpuPct === null) return
    const { enabled, thresholdPct } = this.deps.settings()
    if (!enabled) {
      this.state = INITIAL_CPU_ALERT_STATE
      return
    }
    const wasAlerted = this.state.alerted
    const samples = this.deps.samples ?? MACHINE_CPU_ALERT_SAMPLES
    const step = stepCpuAlert(this.state, cpuPct, { thresholdPct, samples })
    this.state = step.state
    if (wasAlerted && !step.state.alerted) log.info('cpu back below threshold', { cpuPct, thresholdPct })
    if (!step.fire) return
    const minutes = Math.round((step.state.above * (this.deps.intervalMs ?? MACHINE_CPU_SAMPLE_INTERVAL_MS)) / 60_000)
    log.info('cpu high', { cpuPct, thresholdPct, minutes })
    this.deps.onAlert({ cpuPct, thresholdPct, minutes })
  }
}

export interface CpuAlertWiring {
  getSetting: (key: string) => string | null
  emit: (channel: string, payload: unknown) => void
  push: (message: { title: string; body: string; data: { threadId: string; kind: 'machine-cpu' } }) => void
  machineName: () => string
}

/** Start the monitor with its settings read from this backend's settings table. Returns a stop function. */
export function startMachineCpuAlerts(wiring: CpuAlertWiring): () => void {
  const monitor = new MachineCpuMonitor({
    settings: () => ({
      enabled: cpuAlertEnabled(wiring.getSetting(MACHINE_CPU_ALERT_ENABLED_SETTING)),
      thresholdPct: parseCpuThreshold(wiring.getSetting(MACHINE_CPU_ALERT_THRESHOLD_SETTING)),
    }),
    onAlert: (event) => {
      wiring.emit(MachineChannels.CPU_HIGH, event)
      wiring.push({ ...cpuHighText(wiring.machineName(), event), data: { threadId: '', kind: 'machine-cpu' } })
    },
  })
  monitor.start()
  return () => monitor.stop()
}
