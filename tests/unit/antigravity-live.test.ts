/**
 * The Antigravity composer pickers against the real `agy acp`: start on a
 * model and effort in auto mode, send a turn, switch model, change effort,
 * change mode, send again. Skipped unless SB_LIVE_AGY=1, since it needs agy
 * installed and signed in, and each turn spends that account's quota.
 *
 *   SB_LIVE_AGY=1 npx vitest run tests/unit/antigravity-live.test.ts --maxWorkers=2
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { AcpAdapter } from '../../src/main/provider/adapters/acp/acp-adapter'
import { genericAcpLaunchConfig } from '../../src/main/provider/adapters/acp/agents'
import { probeAcpCatalog } from '../../src/main/provider/adapters/acp/acp-catalog'
import type { RuntimeEvent } from '../../src/shared/provider-events'

const LIVE = process.env.SB_LIVE_AGY === '1'
const cwd = LIVE ? mkdtempSync(join(tmpdir(), 'sb-agy-live-')) : ''

afterAll(() => {
  if (cwd) rmSync(cwd, { recursive: true, force: true })
})

describe.skipIf(!LIVE)('Antigravity pickers, live', () => {
  it('the catalog probe lists every model with its own effort levels', { timeout: 120_000 }, async () => {
    const scratchHome = process.env.HOME
    process.env.HOME = userInfo().homedir
    try {
      const models = await probeAcpCatalog(genericAcpLaunchConfig('antigravity'), { overlay: {}, timeoutMs: 90_000 })
      expect(models.length).toBeGreaterThan(1)
      // Every model was asked: each row says what it takes, none for a model without levels.
      expect(models.every((m) => Array.isArray(m.effortLevels))).toBe(true)
      expect(models.filter((m) => m.effortLevels!.length > 0).length).toBeGreaterThan(1)
    } finally {
      process.env.HOME = scratchHome
    }
  })

  it('applies model, effort and mode picks and answers a turn after each', { timeout: 240_000 }, async () => {
    // The test setup gives every test a scratch HOME; agy's sign-in lives in the real one.
    const scratchHome = process.env.HOME
    process.env.HOME = userInfo().homedir
    const adapter = new AcpAdapter(genericAcpLaunchConfig('antigravity'))
    const events: RuntimeEvent[] = []
    const threadId = 'agy-live'
    const turnEnds = () => events.filter((e) => e.type === 'turn.completed').length
    const waitTurn = async (before: number) => {
      const deadline = Date.now() + 90_000
      while (turnEnds() === before && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200))
      expect(turnEnds()).toBeGreaterThan(before)
    }
    const variants = () =>
      events.filter((e) => e.type === 'model.variants').at(-1) as
        | Extract<RuntimeEvent, { type: 'model.variants' }>
        | undefined
    const reply = (from: number) =>
      events
        .slice(from)
        .filter((e): e is Extract<RuntimeEvent, { type: 'content' }> => e.type === 'content')
        .filter((e) => e.streamKind === 'assistant')
        .map((e) => e.text)
        .join('')
    const errors = () => events.filter((e) => e.type === 'error')

    try {
      await adapter.startSession(
        { threadId, provider: 'antigravity', cwd, model: 'gemini-4-neon/high', runtimeMode: 'auto' },
        (event) => events.push(event),
      )
      const models = (await adapter.listModels(threadId)).map((m) => m.id)
      expect(models).toContain('gemini-4-neon')
      expect(models).toContain('gemini-4-carbon')
      expect(variants()).toMatchObject({ modelId: 'gemini-4-neon', currentVariant: 'high' })
      expect(variants()!.availableVariants).toEqual(expect.arrayContaining(['low', 'medium', 'high']))

      let from = events.length
      let ends = turnEnds()
      await adapter.sendTurn(threadId, 'Reply with the single word one.', 'auto')
      await waitTurn(ends)
      expect(reply(from).toLowerCase()).toContain('one')

      // The model picker: another model at its own level.
      await adapter.setModel(threadId, 'gemini-4-carbon/low')
      expect(variants()).toMatchObject({ modelId: 'gemini-4-carbon', currentVariant: 'low' })
      // The effort picker: the same model, another level.
      await adapter.setModel(threadId, 'gemini-4-carbon/medium')
      expect(variants()).toMatchObject({ modelId: 'gemini-4-carbon', currentVariant: 'medium' })
      // The runtime mode picker.
      await adapter.setRuntimeMode(threadId, 'plan')
      expect(adapter.runtimeModeOf(threadId)).toBe('plan')

      from = events.length
      ends = turnEnds()
      await adapter.sendTurn(threadId, 'Reply with the single word two.', 'plan')
      await waitTurn(ends)
      expect(reply(from).toLowerCase()).toContain('two')

      await adapter.setRuntimeMode(threadId, 'auto')
      expect(errors()).toEqual([])
    } finally {
      await adapter.stopSession(threadId)
      process.env.HOME = scratchHome
    }
  })
})
