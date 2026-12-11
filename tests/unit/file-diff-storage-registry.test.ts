/**
 * The "Keep file diffs" gate, end to end through the registry: the live card
 * and the stored card are made from one transform, so a reload cannot show
 * more than the live chat did.
 *
 * Off must drop both file versions before anything sees them: before the
 * event reaches the bus, and before the row reaches SQLite.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SETTING_KEEP_FILE_DIFFS } from '../../src/shared/file-diff-storage'

const settings = new Map<string, string>()
const mirrored: Array<{ id: string; fileDiff?: { oldContent: string; newContent: string; diffOmitted?: unknown } }> = []

vi.mock('../../src/main/db/database', () => ({
  threadFamilyIds: (id: string) => [id],
  setConversationStatusLine: () => {},
  saveActivityMessageIfAbsent: (row: { id: string; fileDiff?: never }) => {
    mirrored.push(row)
    return true
  },
  recordThreadSession: () => {},
  resolveRootThreadId: (id: string) => id,
  updateConversationSessionId: () => {},
  saveMessageIfAbsent: () => true,
  getSetting: (key: string) => settings.get(key) ?? null,
  listParentsWithPendingHubWakes: () => [],
}))

import { ProviderRegistry } from '../../src/main/provider/provider-registry'
import type { RuntimeEvent, RuntimeFileEditedEvent } from '../../src/shared/provider-events'

const execFileP = promisify(execFile)
const dirs: string[] = []

beforeEach(() => {
  settings.clear()
  mirrored.length = 0
})

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function repo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'sb-diff-gate-'))
  dirs.push(dir)
  const git = (...args: string[]) => execFileP('git', args, { cwd: dir })
  await git('init', '-q')
  await git('config', 'user.email', 't@example.com')
  await git('config', 'user.name', 'T')
  await writeFile(join(dir, 'a.txt'), 'one\ntwo\n')
  await git('add', '-A')
  await git('commit', '-qm', 'init')
  return dir
}

type Internals = {
  publish: (e: RuntimeEvent) => void
  checkpoints: { beginTurn: (threadId: string, cwd: string) => Promise<void> }
  emitFileEdits: (threadId: string, turnEndedAt: number) => Promise<void>
}

/** `viaTool: false` writes the file the way another chat or the user's editor would. */
async function oneEditedFile({ viaTool = true } = {}): Promise<RuntimeFileEditedEvent[]> {
  const cwd = await repo()
  const host = { handle: () => {}, emit: () => {}, on: () => {} }
  const registry = new ProviderRegistry(host as never, new Map())
  const internals = registry as unknown as Internals
  const cards: RuntimeFileEditedEvent[] = []
  registry.bus.subscribe((e) => {
    if (e.type === 'file.edited') cards.push(e)
  })
  await internals.checkpoints.beginTurn('t1', cwd)
  if (!viaTool) await writeFile(join(cwd, 'a.txt'), 'one\ntwo changed\nthree\n')
  else await writeThroughTool(internals, cwd)
  const emitFileEdits = vi.spyOn(internals, 'emitFileEdits')
  internals.publish({ type: 'turn.completed', threadId: 't1' } as RuntimeEvent)
  await emitFileEdits.mock.results[0]?.value
  return cards
}

async function writeThroughTool(internals: Internals, cwd: string): Promise<void> {
  internals.publish({
    type: 'tool.started',
    threadId: 't1',
    toolId: 'tool-1',
    toolName: 'Write',
    input: { file_path: join(cwd, 'a.txt'), content: 'one\ntwo changed\nthree\n' },
  } as RuntimeEvent)
  await writeFile(join(cwd, 'a.txt'), 'one\ntwo changed\nthree\n')
  internals.publish({ type: 'tool.completed', threadId: 't1', toolId: 'tool-1', output: '' } as RuntimeEvent)
}

/** The mirror also writes tool rows; only the card rows matter here. */
const diffRows = () => mirrored.filter((row) => row.fileDiff)

describe('keep file diffs', () => {
  it('sends and stores both file versions while the setting is on', async () => {
    const [card] = await oneEditedFile()
    expect(card?.oldContent).toBe('one\ntwo\n')
    expect(card?.newContent).toBe('one\ntwo changed\nthree\n')
    expect(card?.diffOmitted).toBeUndefined()
    expect(diffRows()[0]?.fileDiff?.newContent).toBe('one\ntwo changed\nthree\n')
  })

  it('sends and stores the counts only while the setting is off', async () => {
    settings.set(SETTING_KEEP_FILE_DIFFS, 'false')
    const [card] = await oneEditedFile()
    expect(card?.oldContent).toBe('')
    expect(card?.newContent).toBe('')
    expect(card?.relPath).toBe('a.txt')
    expect(card?.diffOmitted).toEqual({ reason: 'setting', addedLines: 2, removedLines: 1, countsExact: true })
    // A client that never heard of diffOmitted still knows not to offer Reject.
    expect(card?.noRevert).toBe('unknown')
  })

  it('still says whose tools wrote the file while the setting is off', async () => {
    // Attribution rides on its own field, not on the absence of noRevert,
    // which a counted card always sets.
    settings.set(SETTING_KEEP_FILE_DIFFS, 'false')
    const [card] = await oneEditedFile()
    expect(card?.wroteIt).toBe(true)
  })

  it('writes no file content to the database while the setting is off', async () => {
    settings.set(SETTING_KEEP_FILE_DIFFS, 'false')
    await oneEditedFile()
    expect(diffRows()).toHaveLength(1)
    expect(diffRows()[0]?.fileDiff?.oldContent).toBe('')
    expect(diffRows()[0]?.fileDiff?.newContent).toBe('')
    expect(diffRows()[0]?.fileDiff?.diffOmitted).toEqual({
      reason: 'setting',
      addedLines: 2,
      removedLines: 1,
      countsExact: true,
    })
  })

  it('sends and stores no card for a change made outside the chat while the setting is off', async () => {
    // No diff, no revert, nothing to do: a card would be noise.
    settings.set(SETTING_KEEP_FILE_DIFFS, 'false')
    expect(await oneEditedFile({ viaTool: false })).toEqual([])
    expect(diffRows()).toEqual([])
  })

  it('still shows a change made outside the chat while the setting is on', async () => {
    const [card] = await oneEditedFile({ viaTool: false })
    expect(card?.noRevert).toBe('outside')
    expect(diffRows()).toHaveLength(1)
  })
})
