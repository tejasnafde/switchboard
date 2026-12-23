import type { ChatMessage } from '@shared/types'
import { isReasoningMessage } from '@shared/reasoning'

const MAX_CACHE_ENTRIES = 4000
const WIDTH_BUCKET_PX = 40
const MAX_COLUMN_WIDTH = 820

interface CachedHeight {
  sig: string
  height: number
}

const heightCache = new Map<string, CachedHeight>()

/** Bucket the scroll container width so minor resizes still hit, capped at the 820px content column. */
export function widthBucketOf(containerWidth: number): number {
  const clamped = Math.max(320, Math.min(MAX_COLUMN_WIDTH, containerWidth || MAX_COLUMN_WIDTH))
  return Math.round(clamped / WIDTH_BUCKET_PX) * WIDTH_BUCKET_PX
}

/** Fast structural signature of a turn's content so a mutated turn (streaming, diff resolve) invalidates cleanly. */
export function turnContentSignature(group: readonly ChatMessage[], showFileDiffs: boolean): string {
  let parts = showFileDiffs ? '1' : '0'
  for (let i = 0; i < group.length; i++) {
    const m = group[i]
    parts += `|${m.id}:${m.content.length}:${m.toolCalls?.length ?? 0}:${m.images?.length ?? 0}:${m.fileDiff?.status ?? ''}:${m.reasoning ? 1 : 0}:${m.approval?.status ?? ''}:${m.plan ? 1 : 0}:${m.question?.status ?? ''}:${m.todos?.items.length ?? 0}`
  }
  return parts
}

function cacheKey(turnKey: string, widthBucket: number): string {
  return `${widthBucket}:${turnKey}`
}

export function getCachedTurnHeight(
  turnKey: string,
  containerWidth: number,
  group: readonly ChatMessage[],
  showFileDiffs: boolean,
): number | undefined {
  const key = cacheKey(turnKey, widthBucketOf(containerWidth))
  const entry = heightCache.get(key)
  if (!entry) return undefined
  if (entry.sig !== turnContentSignature(group, showFileDiffs)) return undefined
  // Refresh LRU recency
  heightCache.delete(key)
  heightCache.set(key, entry)
  return entry.height
}

export function setCachedTurnHeight(
  turnKey: string,
  containerWidth: number,
  group: readonly ChatMessage[],
  showFileDiffs: boolean,
  height: number,
): void {
  if (!Number.isFinite(height) || height <= 0) return
  const key = cacheKey(turnKey, widthBucketOf(containerWidth))
  const sig = turnContentSignature(group, showFileDiffs)
  heightCache.delete(key)
  heightCache.set(key, { sig, height })
  if (heightCache.size > MAX_CACHE_ENTRIES) {
    const oldest = heightCache.keys().next().value
    if (oldest !== undefined) heightCache.delete(oldest)
  }
}

export function clearTurnHeightCache(): void {
  heightCache.clear()
}

const estimateMemo = new WeakMap<
  readonly ChatMessage[],
  { widthBucket: number; showFileDiffs: boolean; height: number }
>()

/**
 * Cheap content-based height estimate for turns that have not been measured
 * yet. Aims within ~15-25% of true rendered height so scrolling up through
 * unmeasured turns avoids 10x size corrections and layout cascades.
 * Memoized by turn-array identity so TanStack Virtual's repeated full-list
 * `getMeasurements()` passes stay O(1).
 */
export function estimateTurnHeight(
  group: readonly ChatMessage[],
  containerWidth: number,
  showFileDiffs: boolean,
): number {
  const bucket = widthBucketOf(containerWidth)
  const cached = estimateMemo.get(group)
  if (cached && cached.widthBucket === bucket && cached.showFileDiffs === showFileDiffs) {
    return cached.height
  }
  const colWidth = Math.max(320, Math.min(MAX_COLUMN_WIDTH, containerWidth || MAX_COLUMN_WIDTH))
  const proseCharsPerLine = Math.max(36, Math.floor((colWidth - 48) / 7.5))
  // Role label + timestamp + outer row margin
  let height = 42
  let inActivityRun = false
  let inFilesRun = false

  for (let i = 0; i < group.length; i++) {
    const m = group[i]
    const hasBody = Boolean(m.content)
    const isActivity =
      isReasoningMessage(m) ||
      (Boolean(m.toolCalls?.length) &&
        !hasBody &&
        !m.images?.length &&
        !m.approval &&
        !m.plan &&
        !m.todos?.items.length &&
        !m.question &&
        !m.fileDiff &&
        !m.denial)
    if (isActivity) {
      inFilesRun = false
      if (!inActivityRun) {
        height += 32
        inActivityRun = true
      }
      continue
    }
    inActivityRun = false

    if (m.fileDiff && !hasBody) {
      if (!showFileDiffs) {
        if (!inFilesRun) {
          height += 34
          inFilesRun = true
        }
        continue
      }
      inFilesRun = false
      // Resolved cards start collapsed (~44px); pending cards start expanded (bounded to 460px + header).
      if (m.fileDiff.status !== 'pending') {
        height += 48
      } else {
        const diffLines = Math.max(countChar(m.fileDiff.oldContent, 10), countChar(m.fileDiff.newContent, 10))
        height += Math.min(460, Math.max(96, diffLines * 18 + 48)) + 52
      }
      continue
    }
    inFilesRun = false

    if (hasBody) {
      // Bubble padding + action bar + spacing
      height += m.role === 'user' ? 48 : 34
      height += estimateMarkdownHeight(m.content, proseCharsPerLine)
    }
    if (m.images?.length) {
      height += m.images.length === 1 ? 180 : 104
    }
    if (m.toolCalls?.length) {
      height += m.toolCalls.length * 34
    }
    if (m.approval || m.question) height += 160
    if (m.plan) height += 240
    if (m.todos?.items.length) height += 36 + m.todos.items.length * 24
    if (m.denial) height += 40
  }

  const estimated = Math.max(64, Math.round(height))
  estimateMemo.set(group, { widthBucket: bucket, showFileDiffs, height: estimated })
  return estimated
}

function countChar(text: string, code: number): number {
  let n = 0
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === code) n++
  return n
}

function estimateMarkdownHeight(text: string, proseCharsPerLine: number): number {
  let height = 0
  let inFence = false
  let fenceLines = 0
  let fenceVisual = false
  let pos = 0
  const len = text.length

  while (pos <= len) {
    const nl = text.indexOf('\n', pos)
    const end = nl === -1 ? len : nl
    const lineLen = end - pos
    const first = pos < end ? text.charCodeAt(pos) : 0

    // Check for ``` or ~~~ fence toggle (96 = '`', 126 = '~')
    if (
      lineLen >= 3 &&
      ((first === 96 && text.charCodeAt(pos + 1) === 96 && text.charCodeAt(pos + 2) === 96) ||
        (first === 126 && text.charCodeAt(pos + 1) === 126 && text.charCodeAt(pos + 2) === 126))
    ) {
      if (!inFence) {
        inFence = true
        fenceLines = 0
        const info = text.slice(pos + 3, end).trim()
        fenceVisual = info === 'mermaid' || info === 'chart' || info.startsWith('html-live')
      } else {
        height += fenceVisual ? 260 : 52 + fenceLines * 18
        inFence = false
        fenceLines = 0
        fenceVisual = false
      }
    } else if (inFence) {
      fenceLines++
    } else if (lineLen === 0) {
      height += 8
    } else if (first === 124) {
      // '|' markdown table row
      height += 29
    } else if (first === 35) {
      // '#' heading
      height += 32
    } else {
      const wrapped = Math.max(1, Math.ceil(lineLen / proseCharsPerLine))
      height += wrapped * 21
    }

    if (nl === -1) break
    pos = nl + 1
  }

  if (inFence) {
    height += fenceVisual ? 260 : 52 + fenceLines * 18
  }
  return height
}

/**
 * Preserve previous `ChatMessage[]` array references for turns whose message
 * objects did not change. Lets memoized turn rows bail out during streaming
 * updates and history prepends.
 */
export function stabilizeTurnGroups(prev: ChatMessage[][], next: ChatMessage[][]): ChatMessage[][] {
  if (prev.length === 0 || next.length === 0) return next
  const prevByKey = new Map<string, ChatMessage[]>()
  for (let i = 0; i < prev.length; i++) {
    const key = prev[i][0]?.id
    if (key) prevByKey.set(key, prev[i])
  }
  let reused = false
  const out = next.map((group) => {
    const key = group[0]?.id
    const old = key ? prevByKey.get(key) : undefined
    if (!old || old.length !== group.length) return group
    for (let i = 0; i < group.length; i++) {
      if (old[i] !== group[i]) return group
    }
    reused = true
    return old
  })
  return reused ? out : next
}
