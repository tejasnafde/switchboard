import type { ChipOption } from '../ui/chip'

/** The menu value of every connected machine together. */
export const ALL_MACHINES = 'all'

/** This Mac, then every connected remote: the machines a per-machine Settings panel can read. */
export function machineScopeOptions(
  localName: string,
  remotes: ReadonlyArray<{ id: string; name: string }>,
  connections: Readonly<Record<string, string>>,
): ChipOption[] {
  return [
    { value: 'local', label: localName },
    ...remotes.filter((m) => connections[m.id] === 'connected').map((m) => ({ value: m.id, label: m.name })),
  ]
}
