/** Schemes the app hands to the system browser or mail client. */
const EXTERNAL_SCHEMES = new Set(['http:', 'https:', 'mailto:'])

/** The href when it is an absolute http, https or mailto URL, else null. */
export function safeExternalHref(href: string | null | undefined): string | null {
  if (!href) return null
  try {
    return EXTERNAL_SCHEMES.has(new URL(href).protocol) ? href : null
  } catch {
    return null
  }
}

/** The safe external href of the link that holds `target`, if any. */
export function externalLinkAt(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null
  return safeExternalHref(target.closest('a[href]')?.getAttribute('href'))
}

/** Opens through setWindowOpenHandler, which passes the URL to the OS. */
export function openExternalLink(href: string): void {
  window.open(href, '_blank', 'noopener,noreferrer')
}
