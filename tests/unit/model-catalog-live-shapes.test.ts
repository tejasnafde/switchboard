/**
 * The two probe replies Switchboard parses, recorded from the real CLIs on
 * 2026-11-08 (codex-cli 0.163.0 `model/list`, Claude Code 2.1.301
 * `supportedModels()`), trimmed to the first rows.
 *
 * They guard the shapes, not the contents: a model named here may be retired
 * tomorrow. What must keep working is that the ids arrive verbatim in the
 * agent's own order, that an effort level Switchboard does not send (Codex's
 * `ultra`) is dropped rather than offered, and that an alias row keeps the id
 * the CLI says it resolves to.
 */
import { describe, expect, it } from 'vitest'
import { claudeModelOptions } from '../../src/main/provider/claude-models'
import { parseCodexModels } from '../../src/main/provider/adapters/codex-adapter'

const CODEX_MODEL_LIST = {
  data: [
    {
      id: 'gpt-6.1-sol',
      model: 'gpt-6.1-sol',
      displayName: 'GPT-6.1-Sol',
      description: 'Latest workhorse model for coding and everyday work.',
      hidden: false,
      supportedReasoningEfforts: [
        { reasoningEffort: 'low', description: 'Fast responses with lighter reasoning' },
        { reasoningEffort: 'medium', description: 'Balances speed and reasoning depth for everyday tasks' },
        { reasoningEffort: 'high', description: 'Greater reasoning depth for complex problems' },
        { reasoningEffort: 'xhigh', description: 'Extra high reasoning depth for complex problems' },
        { reasoningEffort: 'max', description: 'Maximum reasoning depth for the hardest problems' },
        { reasoningEffort: 'ultra', description: 'Maximum reasoning with automatic task delegation' },
      ],
      defaultReasoningEffort: 'low',
      isDefault: true,
    },
    {
      id: 'gpt-6-astra',
      model: 'gpt-6-astra',
      displayName: 'GPT-6-Astra',
      hidden: false,
      supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'x' }],
      defaultReasoningEffort: 'low',
    },
    { id: 'gpt-6.1-terra', model: 'gpt-6.1-terra', displayName: 'GPT-6.1 Terra', hidden: false },
    { id: 'gpt-6-internal', model: 'gpt-6-internal', displayName: 'Internal', hidden: true },
  ],
  nextCursor: null,
}

const CLAUDE_SUPPORTED_MODELS = [
  {
    value: 'default',
    resolvedModel: 'claude-opus-5-5',
    displayName: 'Default (recommended)',
    description: 'Opus 5.5 · Best for everyday, complex tasks',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    value: 'sonnet',
    resolvedModel: 'claude-sonnet-5-5',
    displayName: 'Sonnet 5.5',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku 5.5', supportsEffort: false },
]

describe('a recorded codex model/list', () => {
  it('lists the models in the CLI order, without the hidden one', () => {
    expect(parseCodexModels(CODEX_MODEL_LIST).map((m) => m.id)).toEqual(['gpt-6.1-sol', 'gpt-6-astra', 'gpt-6.1-terra'])
  })

  it('keeps the efforts Switchboard sends and drops the one it does not', () => {
    const sol = parseCodexModels(CODEX_MODEL_LIST)[0]
    expect(sol.effortLevels).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(sol.defaultEffort).toBe('low')
  })

  it('tiers the newest family the way the picker groups it', () => {
    expect(parseCodexModels(CODEX_MODEL_LIST).map((m) => m.tier)).toEqual(['max', 'max', 'balanced'])
  })
})

describe('a recorded Claude supportedModels()', () => {
  it('keeps each alias verbatim with the id the CLI resolves it to', () => {
    expect(claudeModelOptions(CLAUDE_SUPPORTED_MODELS)).toEqual([
      {
        id: 'default',
        label: 'Default (recommended)',
        tier: 'balanced',
        resolvedModel: 'claude-opus-5-5',
        effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      },
      {
        id: 'sonnet',
        label: 'Sonnet 5.5',
        tier: 'balanced',
        resolvedModel: 'claude-sonnet-5-5',
        effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      },
      { id: 'haiku', label: 'Haiku 5.5', tier: 'fast', resolvedModel: 'claude-haiku-5-5', effortLevels: [] },
    ])
  })
})
