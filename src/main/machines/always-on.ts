/**
 * Battery hardware detection and effective `alwaysOn` resolution for this backend.
 * Laptops (battery hardware present) report `alwaysOn: false` (may sleep);
 * desktop towers and headless servers default to `alwaysOn: true`, unless
 * overridden by `machine.alwaysOnOverride` in Settings.
 */
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  MACHINE_ALWAYS_ON_OVERRIDE_SETTING,
  parseAlwaysOnOverride,
  resolveAlwaysOn,
  type MachineKind,
} from '@shared/project-anchor'
import type { SettingReader } from '@shared/limit-resume'
import { createMainLogger } from '../logger'

const log = createMainLogger('machines:always-on')

/** Parse macOS `pmset -g batt` output. Presence of `InternalBattery` indicates a laptop. */
export function parseMacOsBatteryOutput(output: string): boolean {
  return /InternalBattery/i.test(output)
}

/** Parse Linux `/sys/class/power_supply/<entry>/type` values. Any `Battery` indicates a laptop. */
export function parseLinuxPowerSupplyTypes(types: readonly string[]): boolean {
  return types.some((t) => t.trim().toLowerCase() === 'battery')
}

let cachedHasBattery: boolean | null = null

/** Probe local hardware once per process. Returns null if the platform probe is inconclusive. */
export function detectBatteryHardware(platform: NodeJS.Platform = process.platform): boolean | null {
  if (cachedHasBattery !== null && platform === process.platform) return cachedHasBattery
  let detected: boolean | null = null
  try {
    if (platform === 'darwin') {
      const out = execFileSync('pmset', ['-g', 'batt'], { encoding: 'utf8', timeout: 2_000 })
      detected = parseMacOsBatteryOutput(out)
    } else if (platform === 'linux') {
      const base = '/sys/class/power_supply'
      const entries = readdirSync(base)
      const types: string[] = []
      for (const entry of entries) {
        try {
          types.push(readFileSync(join(base, entry, 'type'), 'utf8'))
        } catch (err) {
          log.debug('skipping unreadable power_supply entry', { entry, err })
        }
      }
      detected = parseLinuxPowerSupplyTypes(types)
    }
  } catch (err) {
    log.debug('battery hardware probe failed', { platform, err })
    detected = null
  }
  if (platform === process.platform) cachedHasBattery = detected
  return detected
}

/**
 * Compute effective `alwaysOn` for this backend.
 * - Headless servers default to `alwaysOn: true` (servers do not sleep unless overridden).
 * - Desktop apps default to `!hasBattery` (laptops may sleep, desktops stay on; fallback `false` if unknown).
 */
export function resolveLocalAlwaysOn(kind: MachineKind, getSetting: SettingReader): boolean {
  const override = parseAlwaysOnOverride(getSetting(MACHINE_ALWAYS_ON_OVERRIDE_SETTING))
  if (kind === 'server') {
    return resolveAlwaysOn(override, true, true)
  }
  const hasBattery = detectBatteryHardware()
  const detectedAlwaysOn = hasBattery === null ? null : !hasBattery
  return resolveAlwaysOn(override, detectedAlwaysOn, false)
}
