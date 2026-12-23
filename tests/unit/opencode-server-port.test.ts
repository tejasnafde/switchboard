import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { FETCH_BLOCKED_PORTS, startOpencodeServer } from '../../src/main/provider/adapters/opencode/server/process'

const spawned = vi.hoisted(() => ({ ports: [] as number[], ended: [] as number[] }))
vi.mock('cross-spawn', () => ({
  default: () => {
    const port = spawned.ports.shift()!
    const child = Object.assign(new EventEmitter(), {
      pid: port,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => true,
    })
    child.stdin.on('finish', () => {
      spawned.ended.push(port)
      child.emit('close', 0, null)
    })
    child.stdout.write(`${JSON.stringify({ url: `http://127.0.0.1:${port}` })}\n`)
    return child
  },
}))
vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))

it('starts again when the system hands out a port that fetch refuses', async () => {
  spawned.ports = [6000, 49_152]
  await startOpencodeServer({ bin: 'opencode', cwd: '/p', env: {} })
  expect(spawned).toEqual({ ports: [], ended: [6000] })
})

it.each([...FETCH_BLOCKED_PORTS])('fetch refuses port %d', async (port) => {
  await expect(fetch(`http://127.0.0.1:${port}`)).rejects.toMatchObject({ cause: { message: 'bad port' } })
})
