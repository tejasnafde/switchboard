import { useMemo, type CSSProperties } from 'react'
import type { ParsedRead } from '@shared/tool-results'
import { highlightLines, languageOfPath, type HighlightToken } from './highlight'

const MAX_LINES = 500

export const TOKEN_STYLE: Record<NonNullable<HighlightToken['kind']>, CSSProperties> = {
  keyword: { color: 'var(--accent)' },
  string: { color: 'var(--text-success)' },
  comment: { color: 'var(--text-muted)', fontStyle: 'italic' },
  number: { color: 'var(--text-warning)' },
}

export function HighlightedTokens({ tokens }: { tokens: HighlightToken[] }) {
  return tokens.map((token, i) =>
    token.kind ? (
      <span key={i} data-token={token.kind} style={TOKEN_STYLE[token.kind]}>
        {token.text}
      </span>
    ) : (
      <span key={i}>{token.text}</span>
    ),
  )
}

export function FileReadResult({ path, startLine, lines }: ParsedRead) {
  const tokens = useMemo(() => highlightLines(lines.slice(0, MAX_LINES), languageOfPath(path)), [lines, path])
  const gutter = `${String(startLine + tokens.length - 1).length}ch`
  return (
    <div
      data-tool-result="read"
      className="max-h-[260px] overflow-auto rounded-[6px] border border-[var(--border)] bg-[var(--bg-secondary)] py-[6px] font-[family-name:var(--font-mono)] text-[12px] leading-[1.6]"
    >
      {tokens.map((line, i) => (
        <div key={i} className="flex min-w-max gap-[12px] px-[10px]">
          <span className="shrink-0 select-none text-right text-[var(--text-muted)]" style={{ width: gutter }}>
            {startLine + i}
          </span>
          <span className="whitespace-pre text-[var(--text-primary)]">
            <HighlightedTokens tokens={line} />
          </span>
        </div>
      ))}
      {lines.length > tokens.length && (
        <div className="px-[10px] pt-[4px] text-[11px] text-[var(--text-muted)]">
          {lines.length - tokens.length} more lines
        </div>
      )}
    </div>
  )
}
