/**
 * Is the device an agent wants the phone that shows the card? The agent could
 * otherwise tap its own approval, so that phone may only deny
 * (`agent-approvals.ts`). Pure.
 */
import { isRealPhone, type SameDevice } from '@shared/device-panel'
import type { DevicePlatform } from '@shared/device-identity'
import type { FoundDevice } from './platform'

/** What the client that shows the card says about itself, and where its connection came from. */
export interface Requester {
  platform?: DevicePlatform
  model?: string
  /** Left out when the connection came through a tunnel or from this computer: it says nothing about the phone. */
  address?: string
  /** The connection came from this computer, as a virtual device's does. */
  fromHere?: boolean
}

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()

/** `addresses`: what the device itself reports now. */
export function sameDevice(
  device: Pick<FoundDevice, 'id' | 'kind' | 'name' | 'model'>,
  addresses: readonly string[],
  requester: Requester,
): SameDevice {
  const { platform, model, address } = requester
  if (!isRealPhone(device.id)) {
    // An emulator's model name is no real phone's. A simulator's is a real iPhone's too.
    if (device.kind === 'android-emulator')
      return platform === 'android' && !!model && !!device.model && same(model, device.model) ? 'yes' : 'no'
    return platform === 'ios' && !!requester.fromHere && !!model && same(model, device.name) ? 'yes' : 'no'
  }
  if (platform && platform !== 'android' && platform !== 'web') return 'no'
  const sameModel = model && device.model ? same(model, device.model) : null
  const sameAddress = address && addresses.length > 0 ? addresses.some((a) => same(a, address)) : null
  if (sameModel && sameAddress) return 'yes'
  if (sameModel === false && sameAddress === false) return 'no'
  return 'unknown'
}
