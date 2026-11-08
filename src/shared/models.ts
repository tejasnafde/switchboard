import type { AgentType } from './types'
import { isGenericAcpAgent } from './acp-agents'

export interface ModelOption {
  /** Exactly what the provider named, alias and capability suffix included. */
  id: string
  label: string
  tier: 'fast' | 'balanced' | 'max'
  /**
   * Canonical wire id an alias row resolves to, when the provider says so
   * (Claude Agent SDK >= 0.3.260 `ModelInfo.resolvedModel`, e.g. `sonnet` ->
   * `claude-sonnet-5`). Only ever the provider's own answer - never inferred -
   * and read by `reconcileSelectedModel` to match a persisted explicit id
   * against the alias row covering it.
   */
  resolvedModel?: string
  /**
   * Thinking-effort levels the provider says this model accepts (Claude
   * `ModelInfo.supportedEffortLevels`, Codex `model/list`
   * `supportedReasoningEfforts`). An empty list means the model takes none;
   * absent means the provider did not say.
   */
  effortLevels?: ReasoningEffort[]
  /** The level the provider applies when none is sent, when it says (Codex). */
  defaultEffort?: ReasoningEffort
}

/** Pre-session list; a live probe (`catalog-probe.ts`) and then
 *  `model.variants` replace it once one answers. Transcribed from the Claude
 *  Code binary (2.1.301) on 2026-11-08: the CLI lists family aliases, so the
 *  ids each one resolved to are kept here, newest first. Older ids stay in
 *  the list: `model-reconcile.ts` reads it as "ids this build knows are
 *  real", and dropping one would quietly unpin a chat still set to it. */
export const CLAUDE_MODELS: ModelOption[] = [
  { id: 'claude-fable-5-1', label: 'Claude Fable 5.1', tier: 'max' },
  { id: 'claude-fable-5', label: 'Claude Fable 5', tier: 'max' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', tier: 'max' },
  { id: 'claude-opus-5', label: 'Claude Opus 5', tier: 'max' },
  { id: 'claude-opus-4-8', label: 'Claude Opus 4.8', tier: 'max' },
  { id: 'claude-opus-4-7', label: 'Claude Opus 4.7', tier: 'max' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', tier: 'balanced' },
  { id: 'claude-sonnet-5', label: 'Claude Sonnet 5', tier: 'balanced' },
  { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', tier: 'balanced' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', tier: 'fast' },
  { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', tier: 'fast' },
]

/** Pre-session list for Codex, replaced by the `model/list` probe as soon as
 *  one answers. Entries not marked hidden in the codex binary's own
 *  `model/list` (codex-cli 0.163.0, read on 2026-11-08), in its order. */
export const CODEX_MODELS: ModelOption[] = [
  { id: 'gpt-6.1-sol', label: 'GPT-6.1-Sol', tier: 'max' },
  { id: 'gpt-6-astra', label: 'GPT-6-Astra', tier: 'max' },
  { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', tier: 'balanced' },
  { id: 'gpt-6-sol', label: 'GPT-6-Sol', tier: 'max' },
  { id: 'gpt-6-luna', label: 'GPT-6-Luna', tier: 'fast' },
  { id: 'gpt-5.6-sol', label: 'GPT-5.6-Sol', tier: 'max' },
  { id: 'gpt-5.6-terra', label: 'GPT-5.6-Terra', tier: 'balanced' },
  { id: 'gpt-5.6-luna', label: 'GPT-5.6-Luna', tier: 'fast' },
]

/**
 * OpenCode models - popular NVIDIA NIM free-tier models + common
 * OpenCode-compatible providers. Users can type any model ID supported by
 * their opencode provider config (e.g. "nvidia-nim/deepseek-ai/deepseek-r1").
 *
 * Model IDs use OpenCode's `provider/model` format matching the provider
 * block in ~/.config/opencode/opencode.json.
 */
export const OPENCODE_MODELS: ModelOption[] = [
  // NVIDIA NIM free tier
  { id: 'nvidia-nim/z-ai/glm-5.1', label: 'GLM 5.1 (NVIDIA, free)', tier: 'max' },
  { id: 'nvidia-nim/moonshotai/kimi-k2.5', label: 'Kimi K2.5 (NVIDIA, free)', tier: 'max' },
  { id: 'nvidia-nim/minimaxai/minimax-m2.7', label: 'MiniMax M2.7 (NVIDIA, free)', tier: 'balanced' },
  { id: 'nvidia-nim/deepseek-ai/deepseek-v3_2', label: 'DeepSeek V3.2 (NVIDIA, free)', tier: 'balanced' },
  // Google Gemini (requires GEMINI_API_KEY in Settings → Providers).
  // From `opencode models` on 2026-11-08.
  { id: 'google/gemini-4-argon', label: 'Gemini 4 Argon', tier: 'balanced' },
  { id: 'google/gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro (preview)', tier: 'max' },
  { id: 'google/gemini-3.8-flash', label: 'Gemini 3.8 Flash', tier: 'fast' },
  { id: 'google/gemini-3.5-flash', label: 'Gemini 3.5 Flash', tier: 'fast' },
  { id: 'google/gemini-pro-latest', label: 'Gemini Pro (latest)', tier: 'max' },
  { id: 'google/gemini-flash-latest', label: 'Gemini Flash (latest)', tier: 'fast' },
]

/**
 * Thinking-effort levels, weakest first. The union of what the agents accept:
 * Claude takes all five (per model), Codex low to max (it also offers an
 * `ultra` level Switchboard does not send). OpenCode carries its effort in
 * the model id instead (see `shared/effort.ts`).
 */
export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export const EFFORT_LEVELS: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max']

const FAST_TOKENS = new Set(['haiku', 'mini', 'nano', 'flash', 'fast', 'luna'])
const MAX_TOKENS = new Set(['opus', 'fable', 'sol', 'astra', 'pro', 'max', 'ultra', 'large'])

/**
 * Picker tier for a model id no catalog labelled. Matches whole tokens, not
 * substrings: `gemini` must not read as `mini`, nor `minimax` as `max`.
 */
export function inferModelTier(id: string): ModelOption['tier'] {
  const tokens = id.toLowerCase().split(/[^a-z0-9]+/)
  if (tokens.some((t) => FAST_TOKENS.has(t))) return 'fast'
  if (tokens.some((t) => MAX_TOKENS.has(t))) return 'max'
  return 'balanced'
}

export function modelsForAgent(agent: AgentType): ModelOption[] {
  if (agent === 'codex') return CODEX_MODELS
  if (agent === 'opencode') return OPENCODE_MODELS
  // A generic ACP agent's catalog comes only from its own session/new.
  if (isGenericAcpAgent(agent)) return []
  return CLAUDE_MODELS
}

export function defaultModelFor(agent: AgentType): string {
  if (agent === 'codex') return CODEX_MODELS[0].id
  if (agent === 'opencode') return OPENCODE_MODELS[0].id // GLM 5.1
  // Empty means the agent's own default.
  if (isGenericAcpAgent(agent)) return ''
  // Named, not positional: reordering the list used to change the default.
  return 'claude-sonnet-5-5'
}

/**
 * Turn an opencode model ID like `nvidia-nim/z-ai/glm-5.1` into a nice
 * human label like "GLM 5.1 · nvidia-nim". Keeps the full ID visible enough
 * for users to disambiguate, but puts the model name first.
 */
export function formatOpencodeModelLabel(id: string): string {
  const parts = id.split('/')
  const provider = parts[0]
  // For 3-part IDs (openai-compat providers like nvidia-nim/org/model),
  // take the last segment as the model name. For 2-part (google/gemini-2.5-pro),
  // the second segment is the name.
  const modelName = parts[parts.length - 1]
  // Prettify: replace dashes/underscores with spaces, title-case-ish
  const pretty = modelName.replace(/[-_]/g, ' ').replace(/\b(glm|gpt|llm|ai|r1|v3|k2)\b/gi, (s) => s.toUpperCase())
  // Free-tier callouts
  const isFree = id.startsWith('opencode/') || id.endsWith('-free')
  const badge = isFree ? ' · free' : provider === 'nvidia-nim' ? ' · nvidia' : ` · ${provider}`
  return `${pretty}${badge}`
}

const VENDOR_WORD = /^(claude|openai|google|anthropic)\s+/i
const ALL_CATALOG_MODELS: readonly ModelOption[] = [...CLAUDE_MODELS, ...CODEX_MODELS, ...OPENCODE_MODELS]

/**
 * The model's name for a tight chip: its catalog label without the vendor
 * word ("Opus 5", "GPT-5.5"). An id no catalog lists shows as the id with
 * any provider prefix before the last `/` removed.
 */
export function shortModelLabel(
  id: string,
  models: readonly Pick<ModelOption, 'id' | 'label'>[] = ALL_CATALOG_MODELS,
): string {
  const label = models.find((m) => m.id === id)?.label
  if (label) return label.replace(VENDOR_WORD, '')
  return id.slice(id.lastIndexOf('/') + 1)
}
