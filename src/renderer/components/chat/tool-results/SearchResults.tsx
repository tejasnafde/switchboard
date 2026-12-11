import type { ParsedSearch } from '@shared/tool-results'
import { createRendererLogger } from '../../../logger'
import { splitPath } from '../file-mention'

const log = createRendererLogger('chat:tool-results')

const MAX_FILES = 8
const MAX_HITS = 5
const MAX_HIT_CHARS = 300

export interface HighlightSegment {
  text: string
  hit?: true
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function patternRegExp(pattern: string): RegExp {
  try {
    return new RegExp(pattern, 'gi')
  } catch (error) {
    // Ripgrep syntax JS cannot read ((?i), \p{..} variants): match it literally.
    log.debug('search pattern is not a JS regex, highlighting it literally', { error })
    return new RegExp(escapeRegExp(pattern), 'gi')
  }
}

/** Splits `text` into runs that do and do not match `pattern`, case-insensitively. */
export function highlightSegments(text: string, pattern: string | undefined): HighlightSegment[] {
  if (!pattern) return [{ text }]
  const re = patternRegExp(pattern)
  const segments: HighlightSegment[] = []
  let cursor = 0
  for (const match of text.matchAll(re)) {
    if (match[0].length === 0) continue
    if (match.index > cursor) segments.push({ text: text.slice(cursor, match.index) })
    segments.push({ text: match[0], hit: true })
    cursor = match.index + match[0].length
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor) })
  return segments
}

function count(n: number, word: string, plural: string): string {
  return `${n} ${n === 1 ? word : plural}`
}

export function SearchResults({ result }: { result: ParsedSearch }) {
  if (result.files.length === 0) {
    return (
      <div data-tool-result="search" className="px-[10px] py-[6px] text-[12px] text-[var(--text-muted)]">
        No matches
      </div>
    )
  }
  const shown = result.files.slice(0, MAX_FILES)
  const hiddenFiles = result.files.length - shown.length
  return (
    <div
      data-tool-result="search"
      className="overflow-hidden rounded-[6px] border border-[var(--border)] bg-[var(--bg-secondary)] font-[family-name:var(--font-mono)] text-[12px] leading-[1.6]"
    >
      {shown.map((file) => {
        const { dir, base } = splitPath(file.path)
        const hits = file.hits.slice(0, MAX_HITS)
        const hiddenHits = file.hits.length - hits.length
        return (
          <div
            key={file.path}
            data-search-file={file.path}
            className="border-b border-[var(--border)] px-[10px] py-[6px] last:border-b-0"
          >
            <div className="flex min-w-0 items-baseline gap-[8px]">
              <span className="min-w-0 truncate" title={file.path}>
                <span className="text-[var(--text-muted)]">{dir}</span>
                <span className="font-semibold text-[var(--text-primary)]">{base}</span>
              </span>
              {file.hits.length > 0 && (
                <span className="shrink-0 text-[11px] text-[var(--text-muted)]">
                  {count(file.hits.length, 'match', 'matches')}
                </span>
              )}
            </div>
            {hits.map((hit, i) => (
              <div key={i} className="flex min-w-0 gap-[10px]">
                <span className="w-[3ch] shrink-0 select-none text-right text-[var(--text-muted)]">
                  {hit.line ?? ''}
                </span>
                <span className="min-w-0 truncate whitespace-pre text-[var(--text-secondary)]">
                  {highlightSegments(hit.text.trimStart().slice(0, MAX_HIT_CHARS), result.pattern).map((seg, j) =>
                    seg.hit ? (
                      <mark
                        key={j}
                        className="rounded-[2px] bg-[color-mix(in_srgb,var(--warning)_28%,transparent)] px-[1px] text-[var(--text-primary)]"
                      >
                        {seg.text}
                      </mark>
                    ) : (
                      <span key={j}>{seg.text}</span>
                    ),
                  )}
                </span>
              </div>
            ))}
            {hiddenHits > 0 && (
              <div className="pl-[calc(3ch+10px)] text-[11px] text-[var(--text-muted)]">
                {count(hiddenHits, 'more match', 'more matches')}
              </div>
            )}
          </div>
        )
      })}
      {hiddenFiles > 0 && (
        <div className="px-[10px] py-[5px] text-[11px] text-[var(--text-muted)]">
          {count(hiddenFiles, 'more file', 'more files')}
        </div>
      )}
    </div>
  )
}
