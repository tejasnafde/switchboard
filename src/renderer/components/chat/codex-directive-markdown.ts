/**
 * `marked` extensions that draw Codex's text directives (`@shared/codex-directives`):
 * a file citation as a file chip that opens the file (MessageBubble handles the
 * click through `data-cite-path`), a block directive as a quiet activity row,
 * and any other directive by its readable label.
 */
import type { TokenizerAndRendererExtension, Tokens } from 'marked'
import {
  BROWSER_COMPLETE_DIRECTIVE,
  directiveLabel,
  FILE_CITATION_DIRECTIVE,
  matchBlockDirective,
  matchInlineDirective,
  type CodexDirective,
} from '@shared/codex-directives'

type DirectiveToken = Tokens.Generic & { directive: CodexDirective }

const escape = (value: string): string =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')

const ICON_ATTRS =
  'width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"'
const GLOBE_ICON = `<svg ${ICON_ATTRS}><circle cx="8" cy="8" r="6.25"/><path d="M1.75 8h12.5M8 1.75c1.7 1.8 2.5 3.9 2.5 6.25S9.7 12.45 8 14.25C6.3 12.45 5.5 10.35 5.5 8S6.3 3.55 8 1.75Z"/></svg>`
const DOT_ICON = `<svg ${ICON_ATTRS}><circle cx="8" cy="8" r="2.5"/></svg>`

function renderInline(token: DirectiveToken): string {
  const { directive } = token
  const label = escape(directiveLabel(directive))
  const path = directive.name === FILE_CITATION_DIRECTIVE ? directive.attrs.path : undefined
  if (!path) return `<span class="codex-directive">${label}</span>`
  return `<span class="file-chip codex-citation" data-cite-path="${escape(path)}" role="button" tabindex="0" title="Open ${escape(path)}">${label}</span>`
}

function renderBlock(token: DirectiveToken): string {
  const icon = token.directive.name === BROWSER_COMPLETE_DIRECTIVE ? GLOBE_ICON : DOT_ICON
  return `<div class="codex-activity-row">${icon}<span>${escape(directiveLabel(token.directive))}</span></div>\n`
}

const inlineDirective: TokenizerAndRendererExtension = {
  name: 'codexDirective',
  level: 'inline',
  start(src) {
    const index = src.search(/(?<![:\w]):[a-z][a-z0-9-]*[[{]/)
    return index < 0 ? undefined : index
  },
  tokenizer(src) {
    const match = matchInlineDirective(src)
    return match ? { type: 'codexDirective', raw: match.raw, directive: match.directive } : undefined
  },
  renderer: (token) => renderInline(token as DirectiveToken),
}

const blockDirective: TokenizerAndRendererExtension = {
  name: 'codexBlockDirective',
  level: 'block',
  start(src) {
    const index = src.search(/^[ \t]*::[a-z]/m)
    return index < 0 ? undefined : index
  },
  tokenizer(src) {
    const line = /^[^\n]*(?:\n+|$)/.exec(src)?.[0] ?? ''
    const directive = matchBlockDirective(line.trimEnd())
    return directive ? { type: 'codexBlockDirective', raw: line, directive } : undefined
  },
  renderer: (token) => renderBlock(token as DirectiveToken),
}

export const codexDirectiveExtensions = [blockDirective, inlineDirective]
