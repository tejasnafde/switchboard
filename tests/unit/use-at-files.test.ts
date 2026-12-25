// @vitest-environment jsdom
/** The composer's `@` file list: read again on every open, last list shown meanwhile. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useAtFiles } from '../../src/renderer/components/chat/useAtFiles'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const listAll = vi.fn()
let root: Root
let list: ReturnType<typeof useAtFiles>

function Probe() {
  list = useAtFiles()
  return null
}

beforeEach(() => {
  listAll.mockReset()
  ;(window as unknown as { api: unknown }).api = { files: { listAll } }
  root = createRoot(document.createElement('div'))
  act(() => root.render(createElement(Probe)))
})
afterEach(() => act(() => root.unmount()))

describe('the @ file list', () => {
  it('shows a file made since the last open', async () => {
    listAll.mockResolvedValueOnce({ ok: true, files: ['old.ts'] })
    await act(() => list.load('/a'))
    listAll.mockResolvedValueOnce({ ok: true, files: ['old.ts', 'new.ts'] })
    let reading!: Promise<void>
    act(() => {
      reading = list.load('/a')
    })
    expect(list).toMatchObject({ files: ['old.ts'], loading: false })
    await act(() => reading)
    expect(list.files).toEqual(['old.ts', 'new.ts'])
  })

  it('keeps the last list when a read fails, and reads again next time', async () => {
    listAll.mockResolvedValueOnce({ ok: true, files: ['old.ts'] })
    await act(() => list.load('/a'))
    listAll.mockResolvedValueOnce({ ok: false, error: 'EPERM', files: [] })
    await act(() => list.load('/a'))
    expect(list).toMatchObject({ files: ['old.ts'], loading: false })
    listAll.mockRejectedValueOnce(new Error('gone'))
    await act(() => list.load('/a'))
    expect(list).toMatchObject({ files: ['old.ts'], loading: false })
    expect(listAll).toHaveBeenCalledTimes(3)
  })

  it('never shows the files of the folder before', async () => {
    let answerA!: (res: unknown) => void
    listAll.mockReturnValueOnce(new Promise((resolve) => (answerA = resolve)))
    let readingA!: Promise<void>
    act(() => {
      readingA = list.load('/a')
    })
    listAll.mockResolvedValueOnce({ ok: true, files: ['b.ts'] })
    await act(() => list.load('/b'))
    answerA({ ok: true, files: ['a.ts'] })
    await act(() => readingA)
    expect(list).toMatchObject({ files: ['b.ts'], loading: false })
  })
})
