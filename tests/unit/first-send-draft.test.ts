/**
 * A new chat whose first send fails puts the composer's payload back, not the
 * expanded provider text. Regression: the attachment lines came back as plain
 * text, the resend carried no chips, and the bubble showed
 * `[Attached file "x" is saved at: /path]` lines.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { firstSendDraft } from '../../src/renderer/services/draft-chat'
import type { DraftPayload } from '../../src/renderer/stores/draft-store'

afterEach(() => vi.unstubAllGlobals())

const expanded = 'read this\n\n[Attached file "a.pdf" is saved at: /x/a.pdf]'

describe('firstSendDraft', () => {
  it('returns the composer payload with its attachment chips', () => {
    let n = 0
    vi.stubGlobal('URL', { createObjectURL: () => `blob:fresh-${++n}` })
    const file = { name: 'shot.png' } as File
    const draft: DraftPayload = {
      text: 'read this',
      pills: [
        {
          id: 'att_1',
          label: 'a.pdf',
          kind: 'file',
          content: '[Attached file "a.pdf" is saved at: /x/a.pdf]',
          attached: true,
        },
      ],
      images: [{ id: 'img_1', file, previewUrl: 'blob:revoked' }],
    }
    const restored = firstSendDraft({ message: expanded, extras: { draft } })
    expect(restored.text).toBe('read this')
    expect(restored.pills).toEqual(draft.pills)
    expect(restored.images).toEqual([{ id: 'img_1', file, previewUrl: 'blob:fresh-1' }])
  })

  it('falls back to the sent text when no payload came with the send', () => {
    expect(firstSendDraft({ message: 'from cmd+K' })).toEqual({ text: 'from cmd+K', pills: [], images: [] })
  })
})
