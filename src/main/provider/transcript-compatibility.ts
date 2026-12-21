import { perfSpan } from '../perf'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, rename, rm, type FileHandle } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { cloneFile } from '../files/clone-file'
import { handOverTranscriptIndex } from '../agent/transcript-index'
import { createMainLogger } from '../logger'

const log = createMainLogger('provider:transcript')

export interface TranscriptSnapshot {
  path: string
  size: number
  mtimeMs: number
  ino: number
  dev: number
  digest: string
  recordCount: number
}

type CompatibleKind = 'target-missing' | 'equal' | 'target-prefix' | 'source-prefix'

export type TranscriptCompatibility =
  | {
      kind: CompatibleKind
      source: TranscriptSnapshot
      target: TranscriptSnapshot | null
    }
  | {
      kind: 'divergent'
      source: TranscriptSnapshot
      target: TranscriptSnapshot
      firstDifferentRecord: number
    }
  | {
      kind: 'unreadable'
      side: 'source' | 'target'
      reason: string
      source: TranscriptSnapshot | null
      target: TranscriptSnapshot | null
    }

export type TranscriptSyncResult =
  | {
      ok: true
      copied: boolean
      compatibility: CompatibleKind
      sourcePath: string
      targetPath: string
    }
  | {
      ok: false
      reason: 'context-conflict' | 'concurrent-modification' | 'io-error'
      detail: string
      sourcePath: string
      targetPath: string
    }

export interface TranscriptSyncOptions {
  beforeReplace?: () => void | Promise<void>
}

const CHUNK_BYTES = 1 << 20
const NEWLINE = 0x0a
const CHANGED_WHILE_READ = 'Transcript changed while it was being read'

type FileState = { size: number; mtimeMs: number; ctimeMs: number; ino: bigint | number; dev: bigint | number }

interface ScannedFile {
  handle: FileHandle
  before: FileState
  hash: ReturnType<typeof createHash>
  newlines: number
  lastByte: number | null
}

/** A record that failed JSON.parse: its 1-based number and its byte offset. */
type InvalidRecord = { recordNumber: number; offset: number }

// JSON validity verdicts keyed by whole-file sha256. The digest comes from the
// bytes of the read that uses the verdict, so a hit proves the same content,
// never only the same metadata. One switch reads a source several times; this
// parses it once.
const validityCache = new Map<string, InvalidRecord | null>()
const MAX_VALIDITY_ENTRIES = 64

function cacheValidity(digest: string, verdict: InvalidRecord | null): void {
  validityCache.delete(digest)
  validityCache.set(digest, verdict)
  if (validityCache.size > MAX_VALIDITY_ENTRIES) {
    const oldest = validityCache.keys().next().value
    if (oldest !== undefined) validityCache.delete(oldest)
  }
}

async function openForRead(path: string): Promise<{ ok: true; handle: FileHandle } | { ok: false; reason: string }> {
  try {
    return { ok: true, handle: await open(path, 'r') }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('transcript open failed', { error })
    return { ok: false, reason: fsError(error) }
  }
}

async function startScan(handle: FileHandle): Promise<ScannedFile> {
  return { handle, before: await handle.stat(), hash: createHash('sha256'), newlines: 0, lastByte: null }
}

function countNewlines(chunk: Buffer, end: number): number {
  let count = 0
  for (let at = chunk.indexOf(NEWLINE); at !== -1 && at < end; at = chunk.indexOf(NEWLINE, at + 1)) count++
  return count
}

async function readChunk(file: ScannedFile, buffer: Buffer, position: number): Promise<Buffer> {
  const { bytesRead } = await file.handle.read(buffer, 0, buffer.length, position)
  const chunk = buffer.subarray(0, bytesRead)
  if (bytesRead > 0) {
    file.hash.update(chunk)
    file.lastByte = chunk[bytesRead - 1]
    file.newlines += countNewlines(chunk, bytesRead)
  }
  return chunk
}

/**
 * Reads both files once, side by side: hashes each and finds the first byte
 * where they differ. Byte equality up to a record boundary is what comparing
 * per-record digests proved, without parsing or hashing each record.
 */
async function scanPair(
  source: ScannedFile,
  target: ScannedFile | null,
): Promise<{ firstDifferentOffset: number | null; recordsBeforeDifference: number }> {
  const sourceBuffer = Buffer.allocUnsafe(CHUNK_BYTES)
  const targetBuffer = Buffer.allocUnsafe(CHUNK_BYTES)
  let firstDifferentOffset: number | null = null
  let recordsBeforeDifference = 0
  let sourceDone = false
  let targetDone = target === null
  for (let position = 0; !sourceDone || !targetDone; position += CHUNK_BYTES) {
    const sourceNewlinesBefore = source.newlines
    const [sourceChunk, targetChunk]: (Buffer | null)[] = await Promise.all([
      sourceDone ? null : readChunk(source, sourceBuffer, position),
      targetDone || !target ? null : readChunk(target, targetBuffer, position),
    ])
    if (sourceChunk && targetChunk && firstDifferentOffset === null) {
      const shared = Math.min(sourceChunk.length, targetChunk.length)
      if (sourceChunk.compare(targetChunk, 0, shared, 0, shared) !== 0) {
        let index = 0
        while (sourceChunk[index] === targetChunk[index]) index++
        firstDifferentOffset = position + index
        recordsBeforeDifference = sourceNewlinesBefore + countNewlines(sourceChunk, index)
      }
    }
    sourceDone ||= !sourceChunk || sourceChunk.length < CHUNK_BYTES
    targetDone ||= !targetChunk || targetChunk.length < CHUNK_BYTES
  }
  return { firstDifferentOffset, recordsBeforeDifference }
}

/**
 * Parses every record once per distinct content. It hashes the bytes it
 * parses, so a write between the scan and this read shows as another digest.
 */
async function findInvalidRecord(
  file: ScannedFile,
  digest: string,
): Promise<{ changed: true } | { changed: false; invalid: InvalidRecord | null }> {
  if (validityCache.has(digest)) {
    const invalid = validityCache.get(digest) ?? null
    cacheValidity(digest, invalid)
    return { changed: false, invalid }
  }
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES)
  // Pieces of a record that spans chunks, joined once its newline arrives.
  const pending: Buffer[] = []
  let recordOffset = 0
  let recordNumber = 0
  let invalid: InvalidRecord | null = null
  for (let position = 0; ;) {
    const { bytesRead } = await file.handle.read(buffer, 0, buffer.length, position)
    if (bytesRead === 0) break
    const chunk = buffer.subarray(0, bytesRead)
    hash.update(chunk)
    const chunkOffset = position
    position += bytesRead
    if (invalid) continue
    let start = 0
    for (let end = chunk.indexOf(NEWLINE); end !== -1; end = chunk.indexOf(NEWLINE, start)) {
      recordNumber++
      const line =
        pending.length > 0 ? Buffer.concat([...pending, chunk.subarray(start, end)]) : chunk.subarray(start, end)
      pending.length = 0
      const stop = line.length > 0 && line[line.length - 1] === 0x0d ? line.length - 1 : line.length
      try {
        JSON.parse(line.toString('utf8', 0, stop))
      } catch (error) {
        log.warn('invalid transcript record', {
          recordNumber,
          error: error instanceof Error ? error.name : 'unknown',
        })
        invalid = { recordNumber, offset: recordOffset }
        break
      }
      start = end + 1
      recordOffset = chunkOffset + start
    }
    if (!invalid && start < chunk.length) pending.push(Buffer.from(chunk.subarray(start)))
  }
  if (hash.digest('hex') !== digest) return { changed: true }
  cacheValidity(digest, invalid)
  return { changed: false, invalid }
}

function snapshotOf(path: string, file: ScannedFile, state: FileState, digest: string): TranscriptSnapshot {
  return {
    path,
    size: state.size,
    mtimeMs: state.mtimeMs,
    ino: Number(state.ino),
    dev: Number(state.dev),
    digest,
    recordCount: file.newlines,
  }
}

/** Digest of one file read once, or null when it is missing, unreadable or changed during the read. */
async function digestOf(path: string): Promise<string | null> {
  const opened = await openForRead(path)
  if (!opened.ok) return null
  try {
    const file = await startScan(opened.handle)
    await scanPair(file, null)
    return sameFileState(file.before, await opened.handle.stat()) ? file.hash.digest('hex') : null
  } finally {
    await opened.handle.close()
  }
}

export async function compareJsonlTranscripts(
  sourcePath: string,
  targetPath: string,
): Promise<TranscriptCompatibility> {
  const span = perfSpan('transcript.compare')
  let result: TranscriptCompatibility | undefined
  try {
    result = await compareTranscripts(sourcePath, targetPath)
    return result
  } finally {
    span.end({ kind: result?.kind ?? 'error', sourceBytes: result?.source?.size, targetBytes: result?.target?.size })
  }
}

async function compareTranscripts(sourcePath: string, targetPath: string): Promise<TranscriptCompatibility> {
  const sourceOpen = await openForRead(sourcePath)
  if (!sourceOpen.ok) {
    return { kind: 'unreadable', side: 'source', reason: sourceOpen.reason, source: null, target: null }
  }
  const targetOpen = await openForRead(targetPath)
  try {
    const source = await startScan(sourceOpen.handle)
    const target = targetOpen.ok ? await startScan(targetOpen.handle) : null
    const { firstDifferentOffset, recordsBeforeDifference } = await scanPair(source, target)
    const sourceDigest = source.hash.digest('hex')
    const targetDigest = target?.hash.digest('hex') ?? ''
    const unreadable = (side: 'source' | 'target', reason: string): TranscriptCompatibility => ({
      kind: 'unreadable',
      side,
      reason,
      source: side === 'target' ? snapshotOf(sourcePath, source, source.before, sourceDigest) : null,
      target: null,
    })
    if (source.lastByte !== null && source.lastByte !== NEWLINE) {
      return unreadable('source', 'Incomplete trailing record')
    }
    if (target && target.lastByte !== null && target.lastByte !== NEWLINE) {
      return unreadable('target', 'Incomplete trailing record')
    }

    const sourceSize = source.before.size
    // When one file is a byte prefix of the other, parsing the longer one
    // covers both; a bad record inside the shared part is still the source's.
    const parseTarget = target !== null && firstDifferentOffset === null && target.before.size > sourceSize
    const verdict =
      parseTarget && target
        ? await findInvalidRecord(target, targetDigest)
        : await findInvalidRecord(source, sourceDigest)

    const sourceAfter = await sourceOpen.handle.stat()
    const targetAfter = targetOpen.ok ? await targetOpen.handle.stat() : null
    if (!sameFileState(source.before, sourceAfter)) return unreadable('source', CHANGED_WHILE_READ)
    if (target && targetAfter && !sameFileState(target.before, targetAfter)) {
      return unreadable('target', CHANGED_WHILE_READ)
    }
    if (verdict.changed) return unreadable(parseTarget ? 'target' : 'source', CHANGED_WHILE_READ)
    if (verdict.invalid) {
      const side = parseTarget && verdict.invalid.offset >= sourceSize ? 'target' : 'source'
      return unreadable(side, `Invalid JSON at record ${verdict.invalid.recordNumber}`)
    }

    const sourceSnapshot = snapshotOf(sourcePath, source, sourceAfter, sourceDigest)
    if (!target || !targetAfter) {
      const reason = targetOpen.ok ? 'unknown' : targetOpen.reason
      if (reason === 'ENOENT') return { kind: 'target-missing', source: sourceSnapshot, target: null }
      return { kind: 'unreadable', side: 'target', reason, source: sourceSnapshot, target: null }
    }
    const targetSnapshot = snapshotOf(targetPath, target, targetAfter, targetDigest)
    if (firstDifferentOffset !== null) {
      return {
        kind: 'divergent',
        source: sourceSnapshot,
        target: targetSnapshot,
        firstDifferentRecord: recordsBeforeDifference,
      }
    }
    if (target.before.size === sourceSize) return { kind: 'equal', source: sourceSnapshot, target: targetSnapshot }
    return {
      kind: target.before.size < sourceSize ? 'target-prefix' : 'source-prefix',
      source: sourceSnapshot,
      target: targetSnapshot,
    }
  } finally {
    await sourceOpen.handle.close()
    if (targetOpen.ok) await targetOpen.handle.close()
  }
}

// The source CLI is stopped just before a profile switch, but it keeps
// writing for a moment (a stopped background task appends its notification
// about two seconds later). A change on the source side alone is that tail,
// so compare again once it lands. A change on the target side still aborts.
const SOURCE_SETTLE_ATTEMPTS = 3
const SOURCE_SETTLE_DELAY_MS = 750
const SOURCE_CHANGED = Symbol('source-changed')

type TargetBaseline = { digest?: string | null }

type SyncAttempt = TranscriptSyncResult & { [SOURCE_CHANGED]?: true }

export async function synchronizeCompatibleTranscript(
  sourcePath: string,
  targetPath: string,
  options: TranscriptSyncOptions & { settle?: () => Promise<void> } = {},
): Promise<TranscriptSyncResult> {
  // The target seen by the first attempt. A retry that finds any other target
  // (changed, created or deleted) aborts, so a retry never overwrites it.
  const baseline: TargetBaseline = {}
  for (let attempt = 1; ; attempt++) {
    const { [SOURCE_CHANGED]: sourceChanged, ...result } = await synchronizeOnce(
      sourcePath,
      targetPath,
      options,
      baseline,
    )
    if (!sourceChanged || attempt >= SOURCE_SETTLE_ATTEMPTS) return result
    await (options.settle?.() ?? new Promise((resolve) => setTimeout(resolve, SOURCE_SETTLE_DELAY_MS)))
  }
}

async function synchronizeOnce(
  sourcePath: string,
  targetPath: string,
  options: TranscriptSyncOptions,
  baseline: TargetBaseline,
): Promise<SyncAttempt> {
  try {
    const initial = await compareJsonlTranscripts(sourcePath, targetPath)
    if (initial.kind === 'unreadable' && initial.side === 'source' && initial.reason === CHANGED_WHILE_READ) {
      return { ...conflict(sourcePath, targetPath, initial.kind), [SOURCE_CHANGED]: true }
    }
    if (!(initial.kind === 'unreadable' && initial.side === 'target')) {
      const target = initial.target?.digest ?? null
      if (baseline.digest === undefined) baseline.digest = target
      else if (baseline.digest !== target) {
        return {
          ok: false,
          reason: 'concurrent-modification',
          detail: 'Target transcript changed while the switch waited for the source to settle',
          sourcePath,
          targetPath,
        }
      }
    }
    if (initial.kind === 'divergent' || initial.kind === 'unreadable') {
      return conflict(sourcePath, targetPath, initial.kind)
    }
    if (initial.kind === 'equal' || initial.kind === 'source-prefix') {
      return {
        ok: true,
        copied: false,
        compatibility: initial.kind,
        sourcePath,
        targetPath,
      }
    }

    await options.beforeReplace?.()
    const confirmed = await compareJsonlTranscripts(sourcePath, targetPath)
    if (!sameEvidence(initial, confirmed)) {
      return {
        ...(onlySourceChanged(initial, confirmed) ? { [SOURCE_CHANGED]: true as const } : {}),
        ok: false,
        reason: 'concurrent-modification',
        detail: 'Source or target transcript changed after compatibility was checked',
        sourcePath,
        targetPath,
      }
    }

    await mkdir(dirname(targetPath), { recursive: true })
    const temporaryPath = join(dirname(targetPath), `.${basename(targetPath)}.switchboard-${randomUUID()}`)
    try {
      const copySpan = perfSpan('transcript.copy', { sourceBytes: confirmed.source?.size })
      try {
        await cloneFile(sourcePath, temporaryPath)
      } finally {
        copySpan.end()
      }
      // The clone must hold the bytes that were checked. Hashing the clone
      // proves that without reading the source again.
      if ((await digestOf(temporaryPath)) !== confirmed.source?.digest) {
        return {
          [SOURCE_CHANGED]: true,
          ok: false,
          reason: 'concurrent-modification',
          detail: 'Source transcript changed while its replacement was copied',
          sourcePath,
          targetPath,
        }
      }

      const beforeRename = await compareJsonlTranscripts(sourcePath, targetPath)
      if (!sameEvidence(confirmed, beforeRename)) {
        return {
          ...(onlySourceChanged(confirmed, beforeRename) ? { [SOURCE_CHANGED]: true as const } : {}),
          ok: false,
          reason: 'concurrent-modification',
          detail: 'Source or target transcript changed before replacement',
          sourcePath,
          targetPath,
        }
      }

      await rename(temporaryPath, targetPath)
      if ((await digestOf(targetPath)) !== confirmed.source?.digest) {
        return conflict(sourcePath, targetPath, 'installed transcript did not match its source')
      }
      // The copy is a new inode; give it the source's index so its first open is not a full parse.
      void handOverTranscriptIndex(sourcePath, targetPath)
      return {
        ok: true,
        copied: true,
        compatibility: initial.kind,
        sourcePath,
        targetPath,
      }
    } finally {
      await rm(temporaryPath, { force: true })
    }
  } catch (error) {
    log.warn('transcript synchronization failed', { error })
    return {
      ok: false,
      reason: 'io-error',
      detail: error instanceof Error ? error.message : String(error),
      sourcePath,
      targetPath,
    }
  }
}

function onlySourceChanged(a: TranscriptCompatibility, b: TranscriptCompatibility): boolean {
  return a.source?.digest !== b.source?.digest && a.target?.digest === b.target?.digest
}

function sameEvidence(a: TranscriptCompatibility, b: TranscriptCompatibility): boolean {
  return a.kind === b.kind && a.source?.digest === b.source?.digest && a.target?.digest === b.target?.digest
}

function conflict(sourcePath: string, targetPath: string, detail: string): TranscriptSyncResult {
  return {
    ok: false,
    reason: 'context-conflict',
    detail,
    sourcePath,
    targetPath,
  }
}

function sameFileState(before: FileState, after: FileState): boolean {
  return (
    before.size === after.size &&
    before.mtimeMs === after.mtimeMs &&
    before.ctimeMs === after.ctimeMs &&
    before.ino === after.ino &&
    before.dev === after.dev
  )
}

function fsError(error: unknown): string {
  const code = (error as NodeJS.ErrnoException)?.code
  return code || (error instanceof Error ? error.message : String(error))
}
