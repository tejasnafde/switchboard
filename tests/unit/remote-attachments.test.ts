/**
 * Gap 3: file attachments and long-paste folding on remote machines.
 * Covers size-capped remote upload over `app:upload-attachment`, chunked
 * base64 encoding, per-machine attachment mismatch checks, and end-to-end
 * WsHost attachment storage + pruning.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer, WebSocket } from 'ws'

let dataDir = ''
vi.mock('../../src/main/runtime', () => ({ userDataDir: () => dataDir }))
vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}))

import { AppChannels } from '../../src/shared/ipc-channels'
import { LARGE_PASTE_BYTES, MAX_UPLOAD_ATTACHMENT_BYTES } from '../../src/shared/attachments'
import { uploadAttachment, attachmentsDir } from '../../src/main/attachments'
import { WsHost } from '../../src/main/backend/ws-host'
import {
  bytesToBase64,
  hasMismatchedMachineAttachment,
  saveAttachmentForMachine,
  sortAttachments,
} from '../../src/renderer/services/attachment-intake'

describe('Gap 3: remote file attachments and long-paste folding', () => {
  const cleanups: Array<() => void> = []

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sb-remote-att-'))
  })

  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn()
    rmSync(dataDir, { recursive: true, force: true })
  })

  it('caps remote file sorting at MAX_UPLOAD_ATTACHMENT_BYTES', () => {
    const ok = new File([new Uint8Array(1024)], 'notes.txt', { type: 'text/plain' })
    const big = new File([new Uint8Array(1)], 'huge.bin', { type: 'application/octet-stream' })
    Object.defineProperty(big, 'size', { value: MAX_UPLOAD_ATTACHMENT_BYTES + 1024 * 1024 })

    const sorted = sortAttachments([ok, big], undefined, MAX_UPLOAD_ATTACHMENT_BYTES)
    expect(sorted.files.map((f) => f.name)).toEqual(['notes.txt'])
    expect(sorted.refused).toHaveLength(1)
    expect(sorted.refused[0]).toMatchObject({
      name: 'huge.bin',
      reason: '11 MB, over the 10 MB limit',
    })
  })

  it('encodes large buffers to base64 in chunks without call-stack overflow', () => {
    const size = 256 * 1024 + 7
    const bytes = new Uint8Array(size)
    for (let i = 0; i < size; i++) bytes[i] = (i * 31) & 0xff
    const encoded = bytesToBase64(bytes)
    expect(Buffer.from(encoded, 'base64')).toEqual(Buffer.from(bytes))
  })

  it('allows attachments saved on the active remote machine and flags mismatched ones', () => {
    const localPill = { id: 'p1', kind: 'file' as const, label: 'a.txt', content: '', attached: true }
    const vm1Pill = { id: 'p2', kind: 'file' as const, label: 'b.txt', content: '', attached: true, machineId: 'vm-1' }
    const quotePill = { id: 'p3', kind: 'paste' as const, label: 'Pasted text', content: 'hi' }

    expect(hasMismatchedMachineAttachment([vm1Pill, quotePill], 'vm-1')).toBe(false)
    expect(hasMismatchedMachineAttachment([localPill], 'local')).toBe(false)
    expect(hasMismatchedMachineAttachment([localPill], 'vm-1')).toBe(true)
    expect(hasMismatchedMachineAttachment([vm1Pill], 'local')).toBe(true)
    expect(hasMismatchedMachineAttachment([vm1Pill], 'vm-2')).toBe(true)
  })

  it('routes local saves to saveAttachment and remote saves (files + long pastes) to uploadAttachment', async () => {
    const saveLocal = vi.fn(async () => ({ path: '/local/att/doc.txt', size: 5 }))
    const uploadRemote = vi.fn(async () => ({ path: '/remote/att/doc.txt', size: 5 }))

    const localRes = await saveAttachmentForMachine(
      'local',
      { name: 'doc.txt', sourcePath: '/tmp/doc.txt', bytes: new TextEncoder().encode('hello') },
      { saveLocal, uploadRemote },
    )
    expect(localRes).toEqual({ path: '/local/att/doc.txt', size: 5, machineId: 'local' })
    expect(saveLocal).toHaveBeenCalledWith({ name: 'doc.txt', sourcePath: '/tmp/doc.txt' })
    expect(uploadRemote).not.toHaveBeenCalled()

    const pasteBytes = new TextEncoder().encode('x'.repeat(LARGE_PASTE_BYTES + 128))
    const remoteRes = await saveAttachmentForMachine(
      'vm-1',
      { name: 'pasted-text-1.txt', bytes: pasteBytes },
      { saveLocal, uploadRemote },
    )
    expect(remoteRes).toEqual({ path: '/remote/att/doc.txt', size: 5, machineId: 'vm-1' })
    expect(uploadRemote).toHaveBeenCalledWith('vm-1', {
      name: 'pasted-text-1.txt',
      data: bytesToBase64(pasteBytes),
    })
  })

  it('uploads files and folded long pastes over WsHost into the remote attachments folder', async () => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    const host = new WsHost(wss)
    host.handle(AppChannels.UPLOAD_ATTACHMENT, (input: { name: string; data: string }) => uploadAttachment(input))
    cleanups.push(() => {
      host.dispose()
      wss.close()
    })
    await new Promise<void>((resolve) => wss.on('listening', () => resolve()))
    const ws = new WebSocket(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}/`)
    cleanups.push(() => ws.terminate())
    await new Promise<void>((resolve) => ws.on('open', () => resolve()))

    const rpc = (id: number, input: { name: string; data: string }) =>
      new Promise<{ ok: boolean; result?: { path: string; size: number }; error?: string }>((resolve) => {
        const onMsg = (raw: WebSocket.RawData) => {
          const frame = JSON.parse(raw.toString()) as {
            k: string
            id?: number
            ok?: boolean
            result?: { path: string; size: number }
            error?: string
          }
          if (frame.k === 'res' && frame.id === id) {
            ws.off('message', onMsg)
            resolve({ ok: Boolean(frame.ok), result: frame.result, error: frame.error })
          }
        }
        ws.on('message', onMsg)
        ws.send(JSON.stringify({ k: 'req', id, ch: AppChannels.UPLOAD_ATTACHMENT, args: [input] }))
      })

    const longPaste = 'line\n'.repeat(Math.ceil((LARGE_PASTE_BYTES + 512) / 5))
    const res = await rpc(1, { name: 'pasted-text-1.txt', data: bytesToBase64(new TextEncoder().encode(longPaste)) })
    expect(res.ok).toBe(true)
    expect(res.result!.path.startsWith(attachmentsDir())).toBe(true)
    expect(readFileSync(res.result!.path, 'utf8')).toBe(longPaste)

    const tooBig = 'A'.repeat(Math.ceil((MAX_UPLOAD_ATTACHMENT_BYTES * 4) / 3) + 16)
    const refused = await rpc(2, { name: 'huge.bin', data: tooBig })
    expect(refused.ok).toBe(false)
    expect(refused.error).toContain('upload limit')
  })
})
