/** whisper-server lifecycle: a stop while the model still loads must not leave the process behind. */
import { describe, expect, it, vi } from 'vitest'
import { WhisperServerManager, type ChildLike } from '../../src/main/stt/whisper-manager'

function setup(allocatePort = async () => 4000) {
  const children: Array<ChildLike & { kill: ReturnType<typeof vi.fn> }> = []
  let healthy = false
  const manager = new WhisperServerManager(
    {
      spawn: () => {
        const child = { on: vi.fn(), kill: vi.fn() }
        children.push(child)
        return child
      },
      allocatePort,
      probeHealth: async () => healthy,
      delay: () => new Promise((resolve) => setTimeout(resolve, 1)),
    },
    { binaryPath: 'whisper', modelPath: 'model', env: {} },
  )
  return { manager, children, answer: () => (healthy = true) }
}

describe('stopping whisper-server during boot', () => {
  it('kills the process that is still loading, and does not retry', async () => {
    const { manager, children } = setup()
    const boot = manager.ensureStarted()
    const failed = expect(boot).rejects.toThrow()
    await vi.waitFor(() => expect(children).toHaveLength(1))
    manager.stop()
    expect(children[0].kill).toHaveBeenCalledTimes(1)
    await failed
    expect(children).toHaveLength(1)
    expect(manager.status).toBe('stopped')
  })

  it('spawns nothing when stopped before it has a port', async () => {
    let give!: (port: number) => void
    const { manager, children } = setup(() => new Promise((resolve) => (give = resolve)))
    const failed = expect(manager.ensureStarted()).rejects.toThrow('stopped')
    manager.stop()
    give(4000)
    await failed
    expect(children).toHaveLength(0)
  })

  it('starts again after such a stop', async () => {
    const { manager, children, answer } = setup()
    const failed = expect(manager.ensureStarted()).rejects.toThrow()
    await vi.waitFor(() => expect(children).toHaveLength(1))
    manager.stop()
    answer()
    expect(await manager.ensureStarted()).toBe(4000)
    await failed
    expect(manager.status).toBe('ready')
    manager.stop()
    expect(children[1].kill).toHaveBeenCalledTimes(1)
  })
})
