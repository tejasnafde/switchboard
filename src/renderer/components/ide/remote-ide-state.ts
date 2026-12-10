/**
 * What the IDE pane shows for a chat on another machine. The editor reaches a
 * remote only through the port its SSH or IAP tunnel forwards, so a machine
 * without one (a paired laptop, or a tunnel whose code-server did not start)
 * says so instead of waiting forever.
 */
export type RemoteIdeState =
  | { kind: 'ready'; port: number }
  | { kind: 'waiting'; label: string }
  | { kind: 'unavailable'; message: string }

export function remoteIdeState(input: {
  machineName: string
  /** Listed under Settings > Machines, so it connects over SSH or IAP. */
  tunnelled: boolean
  connected: boolean
  idePort: number | null
}): RemoteIdeState {
  const name = input.machineName
  if (input.idePort) return { kind: 'ready', port: input.idePort }
  if (!input.tunnelled)
    return {
      kind: 'unavailable',
      message: `The editor is not available for chats on ${name} yet: it opens only on a machine connected over SSH. Use a terminal on ${name} meanwhile.`,
    }
  if (!input.connected) return { kind: 'waiting', label: `Waiting for ${name} to connect…` }
  return {
    kind: 'unavailable',
    message: `${name} is connected, but its editor did not start. Reconnect ${name} to try again.`,
  }
}
