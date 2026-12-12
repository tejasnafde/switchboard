/**
 * Sandboxed iframe `srcdoc` builder for `html-live`, `chart`, and `mermaid`
 * fenced blocks inside assistant messages.
 *
 * Security invariants:
 * - Rendered inside `<iframe sandbox="allow-scripts">` (NO `allow-same-origin`).
 * - Strict meta CSP with `connect-src 'none'` so inline pages can never phone home.
 */

export type VisualBlockKind = 'html-live' | 'chart' | 'mermaid'

export interface ExtractedVisualBlock {
  kind: VisualBlockKind
  title?: string
  body: string
}

const FENCE_RE = /```(html-live|chart|mermaid)([^\n]*)\n([\s\S]*?)```/g

export function extractVisualBlocks(markdown: string): {
  strippedMarkdown: string
  blocks: ExtractedVisualBlock[]
} {
  const blocks: ExtractedVisualBlock[] = []
  const strippedMarkdown = markdown.replace(FENCE_RE, (_match, kind: VisualBlockKind, meta: string, body: string) => {
    const titleMatch = meta.match(/title="([^"]+)"/)
    blocks.push({ kind, title: titleMatch?.[1], body: body.trim() })
    return `\n\n_[Visual: ${titleMatch?.[1] ?? kind}]_\n\n`
  })
  return { strippedMarkdown, blocks }
}

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

function buildChartHtml(rawJson: string, fallbackTitle?: string): string {
  try {
    const parsed = JSON.parse(rawJson) as {
      type?: 'bar' | 'line' | 'table'
      title?: string
      labels?: string[]
      series?: Array<{ name: string; values: number[] }>
    }
    const heading = parsed.title ?? fallbackTitle ?? 'Chart'
    const labels = Array.isArray(parsed.labels) ? parsed.labels.slice(0, 50) : []
    const series = Array.isArray(parsed.series) ? parsed.series.slice(0, 8) : []
    if (parsed.type === 'table' || series.length === 0) {
      const headerCells = ['<th>Label</th>', ...series.map((s) => `<th>${escapeHtml(s.name)}</th>`)].join('')
      const rows = labels
        .map(
          (l, idx) =>
            `<tr><td>${escapeHtml(String(l))}</td>${series.map((s) => `<td>${escapeHtml(String(s.values?.[idx] ?? ''))}</td>`).join('')}</tr>`,
        )
        .join('')
      return `<h3>${escapeHtml(parsed.title ?? fallbackTitle ?? 'Table')}</h3><table><thead><tr>${headerCells}</tr></thead><tbody>${rows}</tbody></table>`
    }
    const maxVal = Math.max(1, ...series.flatMap((s) => s.values ?? []).map((v) => Math.abs(Number(v) || 0)))
    const bars = labels
      .map((l, idx) => {
        const val = Number(series[0]?.values?.[idx] ?? 0)
        const pct = Math.round((Math.abs(val) / maxVal) * 100)
        return `<div class="row"><span class="lbl">${escapeHtml(String(l))}</span><div class="track"><div class="fill" style="width:${pct}%"></div></div><span class="val">${escapeHtml(String(val))}</span></div>`
      })
      .join('')
    return `<h3>${escapeHtml(heading)}</h3><div class="bars">${bars}</div>`
  } catch {
    return `<pre>${escapeHtml(rawJson)}</pre>`
  }
}

export function buildSandboxedVisualSrcDoc(block: ExtractedVisualBlock, theme: 'dark' | 'light'): string {
  const bg = theme === 'dark' ? '#161b22' : '#f6f8fa'
  const text = theme === 'dark' ? '#e6edf3' : '#1f2328'
  const border = theme === 'dark' ? '#30363d' : '#d0d7de'
  const accent = '#1f6feb'
  const csp =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none';"

  const inner =
    block.kind === 'html-live'
      ? block.body
      : block.kind === 'chart'
        ? buildChartHtml(block.body, block.title)
        : `<pre class="mermaid-src">${escapeHtml(block.body)}</pre>`

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<style>
  :root { --sb-bg: ${bg}; --sb-text: ${text}; --sb-border: ${border}; --sb-accent: ${accent}; --sb-muted: #8b949e; --sb-radius: 6px; }
  body { margin: 0; padding: 12px; background: var(--sb-bg); color: var(--sb-text); font: 13px/1.45 -apple-system, BlinkMacSystemFont, sans-serif; }
  h3 { margin: 0 0 10px; font-size: 13px; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { border: 1px solid var(--sb-border); padding: 6px 8px; text-align: left; }
  .bars { display: flex; flex-direction: column; gap: 6px; }
  .row { display: grid; grid-template-columns: 110px 1fr 54px; gap: 8px; align-items: center; font-size: 12px; }
  .track { height: 10px; border-radius: 999px; background: rgba(128,128,128,0.2); overflow: hidden; }
  .fill { height: 100%; background: var(--sb-accent); border-radius: 999px; }
  .val { text-align: right; font-variant-numeric: tabular-nums; }
  pre { margin: 0; white-space: pre-wrap; font-family: ui-monospace, monospace; font-size: 12px; }
</style>
</head>
<body>${inner}</body>
</html>`
}
