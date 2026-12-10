/**
 * Current machine descriptor (`{ installId, label, alwaysOn, kind }`) sent in
 * `ready` frames and `app:get-machine-descriptor`. Set once the database is
 * open in desktop `main/index.ts` and headless `server/index.ts`.
 */
import type { MachineDescriptor } from '@shared/project-anchor'
import { createMainLogger } from '../logger'

const log = createMainLogger('backend:machine-descriptor')

let readDescriptor: (() => MachineDescriptor | null) | null = null

export function setMachineDescriptor(read: () => MachineDescriptor | null): void {
  readDescriptor = read
}

export function currentMachineDescriptor(): MachineDescriptor | null {
  if (!readDescriptor) return null
  try {
    return readDescriptor()
  } catch (err) {
    log.warn('could not read machine descriptor', err)
    return null
  }
}
