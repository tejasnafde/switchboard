// @vitest-environment jsdom
/**
 * The composer's status band: which state wins, when a message counts as
 * long, the band's copy and actions, and the tile of a file that was not
 * attached (its reason, Retry and remove), plus the contrast of their text.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  composerStatusKind,
  limitBandDetail,
  LONG_MESSAGE_CHARS,
  longMessageState,
  offlineBand,
  typedText,
} from '../../src/renderer/services/composer-status'
import { ComposerStatusBand } from '../../src/renderer/components/chat/ComposerStatusBand'
import { AttachmentRefusalTile, extensionLabel } from '../../src/renderer/components/chat/AttachmentRefusalTile'
import { contrastRatio } from './helpers/contrast'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | null = null
let host: HTMLDivElement | null = null

function render(node: ReturnType<typeof createElement>): HTMLDivElement {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() => root!.render(node))
  return host
}

afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
  root = null
  host = null
})

describe('composerStatusKind', () => {
  const none = { offline: false, limited: false, snoozed: false, longMessage: false }

  it('shows nothing when no state holds', () => {
    expect(composerStatusKind(none)).toBeNull()
  })

  it('ranks offline over usage limit over snoozed over long message', () => {
    const all = { offline: true, limited: true, snoozed: true, longMessage: true }
    expect(composerStatusKind(all)).toBe('offline')
    expect(composerStatusKind({ ...all, offline: false })).toBe('limit')
    expect(composerStatusKind({ ...all, offline: false, limited: false })).toBe('snoozed')
    expect(composerStatusKind({ ...none, longMessage: true })).toBe('long-message')
  })
})

describe('longMessageState', () => {
  it('is null at the threshold and counts above it', () => {
    expect(longMessageState('a'.repeat(LONG_MESSAGE_CHARS))).toBeNull()
    expect(longMessageState('a'.repeat(LONG_MESSAGE_CHARS + 1))).toEqual({
      chars: 20_001,
      label: '20.0k',
      canChip: true,
    })
    expect(longMessageState('a'.repeat(48_250))?.label).toBe('48.2k')
    expect(longMessageState('a'.repeat(123_456))?.label).toBe('123k')
  })

  it('does not count pill tokens', () => {
    const value = `${'a'.repeat(LONG_MESSAGE_CHARS)} [[pill:paste_1]]`
    expect(typedText(value)).toBe(`${'a'.repeat(LONG_MESSAGE_CHARS)} `)
    expect(longMessageState(value)?.chars).toBe(LONG_MESSAGE_CHARS + 1)
    expect(longMessageState(`[[pill:${'x'.repeat(LONG_MESSAGE_CHARS)}]]`)).toBeNull()
  })

  it('offers Make it a chip only when the draft has no inline chips', () => {
    const long = 'a'.repeat(LONG_MESSAGE_CHARS + 1)
    expect(longMessageState(long)?.canChip).toBe(true)
    expect(longMessageState(`${long} [[pill:file_1]] tail`)?.canChip).toBe(false)
    expect(longMessageState(`[[pill:file_1]] ${long}`)?.canChip).toBe(false)
  })
})

describe('band copy', () => {
  it('says the reset time and what happens next under the Usage limit title', () => {
    const at = (ms: number) => (ms === 5 ? '15:40' : '?')
    expect(limitBandDetail({ kind: 'none' }, at)).toBeNull()
    expect(limitBandDetail({ kind: 'armed', resetAt: 5 }, at)).toBe(
      'Resumes 15:40. This chat carries on by itself then. A message you send now runs at once.',
    )
    expect(limitBandDetail({ kind: 'disarmed' }, at)).toBe(
      'Auto-resume off. Send a message after the reset to continue.',
    )
  })

  it('offers Reconnect only while the machine is offline', () => {
    expect(offlineBand('connected', false, 'build-vm')).toBeNull()
    expect(offlineBand(undefined, false, 'build-vm')).toEqual({
      title: 'Offline',
      detail: 'Lost the connection to build-vm. Your draft is kept.',
      canReconnect: true,
    })
    expect(offlineBand('error', false, 'build-vm')?.canReconnect).toBe(true)
    expect(offlineBand('connecting', false, 'build-vm')).toEqual({
      title: 'Reconnecting',
      detail: 'Trying build-vm again. Your draft is kept.',
      canReconnect: false,
    })
    expect(offlineBand('error', true, 'build-vm')?.title).toBe('Reconnecting')
  })
})

describe('ComposerStatusBand', () => {
  it('renders the title, the detail and the quiet action before the primary one', () => {
    const now = vi.fn()
    const cancel = vi.fn()
    const el = render(
      createElement(ComposerStatusBand, {
        kind: 'limit',
        tone: 'warn',
        icon: null,
        title: 'Usage limit',
        detail: 'Resumes 15:40.',
        actions: [
          { label: 'Resume now', primary: true, onClick: now },
          { label: 'Cancel auto-resume', onClick: cancel },
        ],
      }),
    )
    const band = el.querySelector('[data-composer-status="limit"]')!
    expect(band.getAttribute('data-tone')).toBe('warn')
    expect(band.textContent).toContain('Usage limit')
    expect(band.textContent).toContain('Resumes 15:40.')
    const buttons = [...band.querySelectorAll('button')]
    expect(buttons.map((b) => b.textContent)).toEqual(['Cancel auto-resume', 'Resume now'])
    act(() => buttons[1].click())
    expect(now).toHaveBeenCalledTimes(1)
    expect(cancel).not.toHaveBeenCalled()
  })

  it('disables an action while it runs', () => {
    const el = render(
      createElement(ComposerStatusBand, {
        kind: 'offline',
        tone: 'warn',
        icon: null,
        title: 'Offline',
        actions: [{ label: 'Reconnect', primary: true, disabled: true, onClick: () => {} }],
      }),
    )
    expect(el.querySelector('button')!.disabled).toBe(true)
  })
})

describe('AttachmentRefusalTile', () => {
  it('shows the reason, retries a failed save and removes the tile', () => {
    const retry = vi.fn()
    const remove = vi.fn()
    const el = render(
      createElement(AttachmentRefusalTile, {
        name: 'report.pdf',
        reason: 'Upload failed',
        onRetry: retry,
        onRemove: remove,
      }),
    )
    const tile = el.querySelector('[data-attachment-refusal]')!
    expect(tile.textContent).toContain('report.pdf')
    expect(tile.textContent).toContain('Upload failed')
    expect(tile.textContent).toContain('PDF')
    act(() => [...tile.querySelectorAll('button')].find((b) => b.textContent === 'Retry')!.click())
    expect(retry).toHaveBeenCalledTimes(1)
    act(() => (tile.querySelector('[aria-label="Remove report.pdf"]') as HTMLButtonElement).click())
    expect(remove).toHaveBeenCalledTimes(1)
  })

  it('has no Retry for a size refusal', () => {
    const el = render(
      createElement(AttachmentRefusalTile, {
        name: 'big.zip',
        reason: '62 MB, over the 50 MB limit',
        onRemove: () => {},
      }),
    )
    expect([...el.querySelectorAll('button')].map((b) => b.textContent)).not.toContain('Retry')
  })

  it('labels the thumb with the extension', () => {
    expect(extensionLabel('report.final.pdf')).toBe('PDF')
    expect(extensionLabel('Makefile')).toBe('FILE')
    expect(extensionLabel('archive.tar.gzip')).toBe('GZIP')
  })
})

describe('contrast', () => {
  const css = readFileSync(resolve(__dirname, '../../src/renderer/styles/global.css'), 'utf8')
  const themes = { dark: /^:root, \.theme-dark \{([^}]*)\}/m, light: /^\.theme-light\s*\{([^}]*)\}/m } as const
  const hex = (theme: keyof typeof themes, name: string): string => {
    const value = css.match(themes[theme])?.[1].match(new RegExp(`${name}:\\s*(#[0-9a-f]{6})\\s*;`, 'i'))?.[1]
    if (!value) throw new Error(`missing ${name} in ${theme}`)
    return value
  }

  it.each(['dark', 'light'] as const)('the tile and band text read at 4.5:1 in %s', (theme) => {
    const tile = hex(theme, '--bg-tertiary')
    const composer = hex(theme, '--bg-secondary')
    expect(contrastRatio(hex(theme, '--text-error'), tile)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(hex(theme, '--text-primary'), tile)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(hex(theme, '--text-secondary'), composer)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(hex(theme, '--accent'), composer)).toBeGreaterThanOrEqual(4.5)
  })
})
