import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { FETCH_BLOCKED_PORTS } from '../../../src/main/provider/adapters/opencode/server/process'

/** Listens on a free loopback port that `fetch` accepts: Windows can hand out one it refuses. */
export async function listenForFetch(server: Server): Promise<number> {
  for (;;) {
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    const { port } = server.address() as AddressInfo
    if (!FETCH_BLOCKED_PORTS.has(port)) return port
    await new Promise((done) => server.close(done))
  }
}
