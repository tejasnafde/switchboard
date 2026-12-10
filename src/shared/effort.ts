/**
 * One thinking-effort control for all three agents. Each agent carries effort
 * differently, so this module turns "agent + model + catalog" into the levels
 * the composer offers, and a pick back into what each agent needs:
 *
 *  - Claude: per model, from the SDK's `supportedEffortLevels`; sent as the
 *    query's `effort` and live through `applyFlagSettings`.
 *  - Codex: per model when `model/list` says (`supportedReasoningEfforts`),
 *    else Low / Medium / High; sent per turn.
 *  - OpenCode: the model's variants, which live in the model id
 *    (`provider/model/<variant>`), so a pick rewrites the model. Any other
 *    ACP agent that reports variants (Antigravity's thinking level) too.
 */
import { speaksAcp } from './acp-agents'
import { EFFORT_LEVELS, type ModelOption, type ReasoningEffort } from './models'
import { claudeRowCovers, exactRow, type RowCovers } from './model-reconcile'
import { isReasoningEffort } from './provider-option-memory'
import type { AgentType } from './types'

const EFFORT_LABELS: Record<ReasoningEffort, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
}

/** What Codex offered before it reported levels per model. */
const CODEX_FALLBACK_LEVELS: ReasoningEffort[] = ['low', 'medium', 'high']

/** Display name for a level. An OpenCode variant may be any string; `''` is its base model. */
export function effortLabel(level: string): string {
  if (!level) return 'Default'
  if (isReasoningEffort(level)) return EFFORT_LABELS[level]
  return level.charAt(0).toUpperCase() + level.slice(1)
}

/**
 * The known levels in a provider's list, weakest first. Entries may be plain
 * strings (Claude) or `{ reasoningEffort }` objects (Codex); anything else is
 * dropped, so a level this build does not know is never offered.
 */
export function parseEffortLevels(raw: unknown): ReasoningEffort[] {
  if (!Array.isArray(raw)) return []
  const named = new Set<unknown>(
    raw.map((entry) =>
      entry && typeof entry === 'object' ? (entry as { reasoningEffort?: unknown }).reasoningEffort : entry,
    ),
  )
  return EFFORT_LEVELS.filter((level) => named.has(level))
}

/** The effort fields of a Claude SDK `ModelInfo` row. */
export function claudeModelEffort(info: {
  supportsEffort?: boolean
  supportedEffortLevels?: readonly string[]
}): Pick<ModelOption, 'effortLevels'> {
  if (Array.isArray(info.supportedEffortLevels)) return { effortLevels: parseEffortLevels(info.supportedEffortLevels) }
  if (info.supportsEffort === false) return { effortLevels: [] }
  // Supported but no list: the three levels every effort model takes.
  if (info.supportsEffort === true) return { effortLevels: ['low', 'medium', 'high'] }
  return {}
}

/** The catalog row describing `model`: an exact id first, then the provider's own matching rule. */
export function modelRowFor(
  models: readonly ModelOption[],
  model: string | undefined,
  covers: RowCovers = exactRow,
): ModelOption | undefined {
  if (!model) return undefined
  return models.find((row) => row.id === model) ?? models.find((row) => covers(row, model))
}

export interface EffortChoice {
  /** A level for Claude and Codex; an OpenCode variant (`''` = base). */
  value: string
  label: string
  /** The level the provider uses when none is sent. */
  isDefault: boolean
}

export interface EffortControl {
  choices: EffortChoice[]
  /** The choice in effect; `''` when it is the provider's unnamed default. */
  value: string
}

export interface EffortControlInput {
  agentType: AgentType
  /** The chat's model pick; empty means the provider default. */
  model?: string
  /** The model the provider reported it is running, when known. */
  resolvedModel?: string
  models: readonly ModelOption[]
  reasoningEffort?: ReasoningEffort
  /** ACP agents: what the agent advertised for the model it runs (`modelId`). */
  variants?: { available: readonly string[]; current: string; modelId?: string }
}

/**
 * The catalog row for an ACP pick, the pick's variant split off. Null when the
 * catalog does not list the model's levels (only Antigravity's probe does).
 */
function acpCatalogEffort(
  models: readonly ModelOption[],
  model: string | undefined,
): { base: string; variant: string; levels: ReasoningEffort[] } | null {
  if (!model) return null
  const exact = models.find((row) => row.id === model)
  if (exact) return exact.effortLevels ? { base: model, variant: '', levels: exact.effortLevels } : null
  const cut = model.lastIndexOf('/')
  const row = cut > 0 ? models.find((r) => r.id === model.slice(0, cut)) : undefined
  return row?.effortLevels ? { base: row.id, variant: model.slice(cut + 1), levels: row.effortLevels } : null
}

/** The control for this chat, or null when its model offers no levels. */
export function effortControlFor(input: EffortControlInput): EffortControl | null {
  if (speaksAcp(input.agentType)) {
    // The catalog knows every model's levels, so a model picked before the
    // agent reported its variants still gets the right choices.
    const known = acpCatalogEffort(input.models, input.model || input.variants?.modelId)
    if (known) {
      if (known.levels.length === 0) return null
      const live = input.variants?.modelId === known.base ? input.variants.current : ''
      return {
        choices: known.levels.map((v) => ({ value: v, label: effortLabel(v), isDefault: false })),
        value: known.variant || live,
      }
    }
    const available = input.variants?.available ?? []
    if (available.length === 0) return null
    return {
      // The base model already reads "Default", so no choice carries the tag.
      choices: available.map((v) => ({ value: v, label: effortLabel(v), isDefault: false })),
      value: input.variants?.current ?? '',
    }
  }
  if (input.agentType === 'claude-code') {
    const picked = input.model || input.resolvedModel
    const row = picked
      ? modelRowFor(input.models, picked, claudeRowCovers)
      : input.models.find((m) => m.id === 'default')
    const levels = row?.effortLevels ?? []
    // The SDK documents High as Claude's default effort.
    return levelControl(levels, levels.includes('high') ? 'high' : undefined, input.reasoningEffort)
  }
  if (input.agentType === 'codex') {
    const row = modelRowFor(input.models, input.model)
    const levels = row?.effortLevels ?? CODEX_FALLBACK_LEVELS
    // Medium is what the composer showed before Codex reported a default.
    return levelControl(levels, row?.defaultEffort ?? 'medium', input.reasoningEffort)
  }
  return null
}

function levelControl(
  levels: readonly ReasoningEffort[],
  fallback: ReasoningEffort | undefined,
  stored: ReasoningEffort | undefined,
): EffortControl | null {
  if (levels.length === 0) return null
  const defaultLevel = fallback && levels.includes(fallback) ? fallback : undefined
  return {
    choices: levels.map((level) => ({ value: level, label: EFFORT_LABELS[level], isDefault: level === defaultLevel })),
    // A level the current model does not take (carried over from another
    // model or agent) is not what runs, so the default is shown instead.
    value: stored && levels.includes(stored) ? stored : (defaultLevel ?? ''),
  }
}

/**
 * Strip a variant suffix (`/low`, `/high`) from an OpenCode model id, given
 * the variants the agent advertises. `variant` is `''` for a base model.
 */
export function splitModelVariant(id: string, variants: readonly string[]): { base: string; variant: string } {
  for (const v of variants) {
    if (v && id.endsWith(`/${v}`)) return { base: id.slice(0, -v.length - 1), variant: v }
  }
  return { base: id, variant: '' }
}

export type EffortPick = { kind: 'effort'; effort: ReasoningEffort } | { kind: 'model'; model: string }

/**
 * What picking `value` changes: the effort, or for OpenCode the model id.
 * Null when there is nothing to change, including an OpenCode pick while no
 * model id is known (rewriting an empty id would name no model).
 */
export function effortPick(
  agentType: AgentType,
  value: string,
  opencode?: { model: string; available: readonly string[] },
): EffortPick | null {
  if (speaksAcp(agentType)) {
    if (!opencode?.model) return null
    const { base } = splitModelVariant(opencode.model, opencode.available)
    return { kind: 'model', model: value ? `${base}/${value}` : base }
  }
  return isReasoningEffort(value) ? { kind: 'effort', effort: value } : null
}

/**
 * The effort a Claude query should start with: the chat's choice, unless the
 * catalog says the model does not take it (a level carried over from another
 * model). No catalog row means no evidence, and the CLI downgrades by itself.
 */
export function claudeQueryEffort(
  effort: ReasoningEffort | undefined,
  model: string | undefined,
  models: readonly ModelOption[],
): ReasoningEffort | undefined {
  const row = model ? modelRowFor(models, model, claudeRowCovers) : models.find((m) => m.id === 'default')
  if (!effort || (row?.effortLevels && !row.effortLevels.includes(effort))) return undefined
  return effort
}

/**
 * The effort to put on a Codex turn: only a level the composer offers for the
 * model (its catalog's, else Low to High). Codex has no `max`, and an older
 * Codex refuses `xhigh`, so a level carried over from another agent leaves
 * the model's own default in effect instead of failing the turn.
 */
export function codexWireEffort(
  effort: ReasoningEffort | undefined,
  model: string | undefined,
  models: readonly ModelOption[],
): ReasoningEffort | undefined {
  const levels = modelRowFor(models, model)?.effortLevels ?? CODEX_FALLBACK_LEVELS
  return effort && levels.includes(effort) ? effort : undefined
}
