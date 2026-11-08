/**
 * The pure half of the pre-session ACP catalog: a recorded `session/new`
 * reply in, picker rows out. An ACP agent reports its models in one of two
 * shapes, so both are checked against replies in the shapes the adapter
 * already handles in a live session.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))

const { acpCatalogModels } = await import('../../src/main/provider/adapters/acp/acp-catalog')
const { genericAcpLaunchConfig } = await import('../../src/main/provider/adapters/acp/agents')

const gemini = genericAcpLaunchConfig('gemini')

describe('acpCatalogModels', () => {
  it('reads the unstable `models` field, keeping the agent order', () => {
    const models = acpCatalogModels(
      {
        models: {
          currentModelId: 'gemini-3.1-pro',
          availableModels: [
            { modelId: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro' },
            { modelId: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
          ],
        },
      },
      gemini,
    )
    expect(models).toEqual([
      { id: 'gemini-3.1-pro', label: 'Gemini 3.1 Pro', tier: 'max' },
      { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', tier: 'fast' },
    ])
  })

  it('reads a model config option, groups flattened', () => {
    const models = acpCatalogModels(
      {
        configOptions: [
          { id: 'thought', category: 'thought_level', type: 'select', currentValue: 'high', options: [] },
          {
            id: 'model',
            category: 'model',
            type: 'select',
            currentValue: 'anthropic/claude-haiku-5-5',
            options: [
              { group: 'Anthropic', options: [{ value: 'anthropic/claude-haiku-5-5', name: 'Haiku 5.5' }] },
              { value: 'mistral/devstral-3', name: 'Devstral 3' },
            ],
          },
        ],
      } as never,
      gemini,
    )
    expect(models.map((m) => m.id)).toEqual(['anthropic/claude-haiku-5-5', 'mistral/devstral-3'])
  })

  it('names a model with no name by its id, and lists it once', () => {
    const models = acpCatalogModels(
      {
        models: {
          availableModels: [
            { modelId: 'local/one', name: '' },
            { modelId: 'local/one', name: 'One' },
          ],
        },
      },
      gemini,
    )
    expect(models).toEqual([{ id: 'local/one', label: 'local/one', tier: 'balanced' }])
  })

  it('reads the config option when the agent sends an empty `models` list', () => {
    const models = acpCatalogModels(
      {
        models: { availableModels: [] },
        configOptions: [
          {
            id: 'model',
            category: 'model',
            type: 'select',
            currentValue: 'mistral/devstral-3',
            options: [{ value: 'mistral/devstral-3', name: 'Devstral 3' }],
          },
        ],
      } as never,
      gemini,
    )
    expect(models.map((m) => m.id)).toEqual(['mistral/devstral-3'])
  })

  it('answers an empty list when the agent reports no catalog', () => {
    expect(acpCatalogModels({}, gemini)).toEqual([])
    expect(acpCatalogModels(null, gemini)).toEqual([])
  })
})
