/**
 * Times a profile switch's transcript sync on a synthetic transcript.
 * Skipped unless SB_BENCH_TRANSCRIPT_MB is set, for example:
 *   SB_BENCH_TRANSCRIPT_MB=100 npx vitest run tests/unit/transcript-sync-bench.test.ts --maxWorkers=1
 * SB_BENCH_TRANSCRIPT_FILE=<path> uses a clone of a real transcript instead.
 * The target profile holds the first 80% of the records, as after an earlier switch.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { copyFile, mkdtemp, open, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { synchronizeCompatibleTranscript } from '../../src/main/provider/transcript-compatibility'

const realFile = process.env.SB_BENCH_TRANSCRIPT_FILE
const megabytes = Number(process.env.SB_BENCH_TRANSCRIPT_MB ?? 0)
const roots: string[] = []

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
})

async function writeTranscript(path: string, bytes: number): Promise<void> {
  const handle = await open(path, 'w')
  try {
    let written = 0
    for (let n = 0; written < bytes; n++) {
      // A mix of short turns and large tool results, like a long agent chat.
      const pad = n % 10 === 0 ? 40_000 : 600
      const line =
        JSON.stringify({ type: n % 2 ? 'assistant' : 'user', uuid: `id-${n}`, message: { text: 'x'.repeat(pad) } }) +
        '\n'
      await handle.write(line)
      written += Buffer.byteLength(line)
    }
  } finally {
    await handle.close()
  }
}

describe.skipIf(!megabytes && !realFile)('transcript sync benchmark', () => {
  it(`syncs a transcript into a profile holding an older prefix`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'sb-transcript-bench-'))
    roots.push(root)
    const sourcePath = join(root, 'source.jsonl')
    const targetPath = join(root, 'target.jsonl')
    if (realFile) await copyFile(realFile, sourcePath)
    else await writeTranscript(sourcePath, megabytes * 1024 * 1024)
    const size = (await stat(sourcePath)).size
    const prefix = Math.floor(size * 0.8)
    const source = await open(sourcePath, 'r')
    const head = Buffer.alloc(prefix)
    await source.read(head, 0, prefix, 0)
    await source.close()
    const cut = head.lastIndexOf(0x0a) + 1
    const target = await open(targetPath, 'w')
    await target.write(head.subarray(0, cut))
    await target.close()

    const started = performance.now()
    const result = await synchronizeCompatibleTranscript(sourcePath, targetPath)
    const ms = Math.round(performance.now() - started)
    console.log(`transcript sync ${(size / 1024 / 1024).toFixed(0)} MB: ${ms} ms`)
    expect(result).toMatchObject({ ok: true, copied: true, compatibility: 'target-prefix' })
  }, 600_000)
})
