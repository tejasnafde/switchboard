/**
 * Keeps the server's event stream open. OpenCode sends nothing again after a
 * drop, so the caller catches up in `onOpen` before new events reach it.
 */
import { createMainLogger } from '../../../../logger'
import type { OpencodeServer } from './process'

const log = createMainLogger('provider:opencode:stream')

/** OpenCode sends a heartbeat every 15 s. */
export const SILENCE_MS = 40_000
/** Without a stream for this long, the server counts as gone. */
export const LOST_MS = 10_000
const RETRY_MS = 250
const CONNECT_TIMEOUT_MS = 3_000

export interface OpencodeEvent {
  id: string
  type: string
  created?: number
  data: Record<string, unknown> & { sessionID?: string }
  /** Set on events kept in the session's log; `seq` grows by session. */
  durable?: { aggregateID: string; seq: number }
}

export function followOpencodeEvents(
  server: OpencodeServer,
  handlers: {
    /** Runs at every connect, before the events of that stream are handed over. */
    onOpen(): Promise<void>
    onEvent(event: OpencodeEvent): void
    onLost(): void
  },
): () => void {
  const stop = new AbortController()

  async function connectOnce(connected: () => void): Promise<void> {
    const attempt = new AbortController()
    let timer = setTimeout(() => attempt.abort(), CONNECT_TIMEOUT_MS)
    let held: OpencodeEvent[] | null = []
    let caughtUp: Promise<void> | undefined
    try {
      await server.stream(
        '/api/event',
        AbortSignal.any([stop.signal, attempt.signal]),
        (raw) => {
          const event = raw as OpencodeEvent
          if (event.type !== 'server.connected') {
            if (held) held.push(event)
            else handlers.onEvent(event)
            return
          }
          caughtUp = handlers.onOpen().then(
            () => {
              if (stop.signal.aborted) return
              const missed = held ?? []
              held = null
              for (const e of missed) handlers.onEvent(e)
              connected()
            },
            (err) => {
              log.warn('could not catch up after connecting', err)
              attempt.abort()
            },
          )
        },
        () => {
          clearTimeout(timer)
          timer = setTimeout(() => attempt.abort(), SILENCE_MS)
        },
      )
    } finally {
      clearTimeout(timer)
      await caughtUp
    }
  }

  void (async () => {
    let lostSince = Date.now()
    while (!stop.signal.aborted) {
      try {
        await connectOnce(() => (lostSince = Infinity))
      } catch (err) {
        if (!stop.signal.aborted) log.debug('event stream ended', err)
      }
      if (stop.signal.aborted) return
      if (lostSince === Infinity) {
        log.warn('lost the OpenCode event stream, connecting again')
        lostSince = Date.now()
      }
      if (Date.now() - lostSince >= LOST_MS) return handlers.onLost()
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
    }
  })()
  return () => stop.abort()
}
