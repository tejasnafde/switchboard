/**
 * Gap 7 backend test: `registerAppHandlers` registers `device-session:scopes`
 * so headless servers (WsHost) report a remote peer's granted scopes, and
 * `setPrWriteScope` updates a paired laptop's live scopes immediately.
 */
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { createMigratedDb } from './helpers/test-db'

vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}))

const { AppChannels } = await import('../../src/shared/ipc-channels')
const { FULL_SCOPES } = await import('../../src/shared/device-auth')
const { WsHost } = await import('../../src/main/backend/ws-host')
const sessions = await import('../../src/main/backend/device-sessions')
const { registerAppHandlers } = await import('../../src/main/ipc/app')

describe('Gap 7: headless device-session:scopes and paired laptop pr-write', () => {
  const cleanups: Array<() => void> = []

  beforeEach(() => {
    createMigratedDb()
  })

  afterEach(() => {
    sessions.setScopeChangeListener(null)
    for (const fn of cleanups.splice(0)) fn()
  })

  it('serves AppChannels.DEVICE_SCOPES on WsHost and reflects live pr-write toggles for a paired laptop', async () => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    const host = new WsHost(
      wss,
      undefined,
      {
        redeem: (code, label, ctx) => sessions.redeemPairingCode(code, label, ['chat', 'terminal'], ctx),
        authenticate: (token, ctx) => {
          const s = sessions.authenticateSession(token, ctx)
          return s ? { id: s.id, scopes: s.scopes } : null
        },
      },
      true,
    )
    sessions.setScopeChangeListener((id, scopes) => host.setSessionScopes(id, scopes))
    registerAppHandlers(host)
    cleanups.push(() => {
      host.dispose()
      wss.close()
    })

    await new Promise<void>((resolve) => wss.on('listening', () => resolve()))
    const ws = new WebSocket(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}/?auth=frame`)
    cleanups.push(() => ws.terminate())
    await new Promise<void>((resolve) => ws.on('open', () => resolve()))

    const waitFrame = (pred: (f: Record<string, unknown>) => boolean) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const onMsg = (raw: WebSocket.RawData) => {
          const frame = JSON.parse(raw.toString()) as Record<string, unknown>
          if (pred(frame)) {
            ws.off('message', onMsg)
            resolve(frame)
          }
        }
        ws.on('message', onMsg)
      })

    const code = sessions.createPairingCode()
    const authedP = waitFrame((f) => f.k === 'authed')
    ws.send(
      JSON.stringify({
        k: 'auth',
        pairing: code.code,
        label: 'Work Laptop',
        device: {
          installId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
          name: 'Work MacBook',
          platform: 'macos',
          osVersion: '15.2',
        },
      }),
    )
    const authed = await authedP
    expect(authed.ok).toBe(true)

    const [view] = sessions.listSessionViews(host.onlineSessionIds())
    expect(view.platform).toBe('macos')
    expect(view.scopes).toEqual(['chat', 'terminal'])

    const callScopes = async (id: number) => {
      const p = waitFrame((f) => f.k === 'res' && f.id === id)
      ws.send(JSON.stringify({ k: 'req', id, ch: AppChannels.DEVICE_SCOPES, args: [] }))
      return await p
    }

    const before = await callScopes(1)
    expect(before).toMatchObject({ ok: true, result: ['chat', 'terminal'] })

    expect(sessions.setPrWriteScope(view.id, true)).toBe(true)
    const afterGrant = await callScopes(2)
    expect(afterGrant).toMatchObject({ ok: true, result: ['chat', 'terminal', 'pr-write'] })

    expect(sessions.setPrWriteScope(view.id, false)).toBe(true)
    const afterRemove = await callScopes(3)
    expect(afterRemove).toMatchObject({ ok: true, result: ['chat', 'terminal'] })
  })

  it('answers FULL_SCOPES on an admin loopback WsHost', async () => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    const host = new WsHost(wss)
    registerAppHandlers(host)
    cleanups.push(() => {
      host.dispose()
      wss.close()
    })
    await new Promise<void>((resolve) => wss.on('listening', () => resolve()))
    const ws = new WebSocket(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}/`)
    cleanups.push(() => ws.terminate())
    await new Promise<void>((resolve) => ws.on('open', () => resolve()))

    const res = await new Promise<Record<string, unknown>>((resolve) => {
      ws.on('message', (raw) => {
        const frame = JSON.parse(raw.toString()) as Record<string, unknown>
        if (frame.k === 'res' && frame.id === 1) resolve(frame)
      })
      ws.send(JSON.stringify({ k: 'req', id: 1, ch: AppChannels.DEVICE_SCOPES, args: [] }))
    })
    expect(res).toMatchObject({ ok: true, result: [...FULL_SCOPES] })
  })
})
