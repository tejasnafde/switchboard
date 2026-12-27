/**
 * What the generic ACP adapter needs to know about one agent: how to find
 * and start it, how to build its env, and the few places where agents
 * differ on the wire. Everything else (prompts, permissions, tool calls,
 * plans, usage, skills, resume) is plain Agent Client Protocol.
 */
import {
  PROTOCOL_VERSION,
  type InitializeRequest,
  type InitializeResponse,
  type RequestPermissionRequest,
} from '@agentclientprotocol/sdk'
import type { GenericAcpAgent } from '@shared/acp-agents'
import type { TurnLimit } from '@shared/limit-resume'
import { appVersion } from '../../../runtime'
import type { ProviderSession, RuntimeMode } from '../../types'
import type { AcpModelInfo } from './session-config'

/** Every provider kind the ACP adapter serves. */
export type AcpProviderKind = 'opencode' | GenericAcpAgent

/** Capabilities a launch config expects `initialize` to advertise. */
export type AcpExpectedCapability = 'loadSession' | 'resume' | 'fork' | 'image' | 'mcpHttp'

/**
 * How Switchboard's runtime mode reaches the agent.
 * - `fixed`: the agent has exactly these two mode ids (OpenCode: build/plan).
 * - `advertised`: use the mode ids `session/new` returns. Plan goes to a
 *   mode with id `plan` when there is one; every other runtime mode goes
 *   back to the mode the session started in. Without a plan mode, plan is
 *   enforced by the permission policy alone. `base` names the mode every
 *   other runtime mode uses, for an agent that can start a session in another.
 */
export type AcpModeStrategy = { kind: 'fixed'; plan: string; other: string } | { kind: 'advertised'; base?: string }

/** A usage limit the agent waits out by itself instead of ending the turn. */
export interface AcpLimitNotice {
  message: string
  limit: TurnLimit
}

/** A compaction the agent started by itself, as its own server reports it. */
export interface AcpCompactionNotice {
  sessionId: string
  /** The message its summary streams in. */
  messageId: string
  /** Set when the summary ended. */
  end?: { result: 'success' } | { result: 'failed'; error: string }
}

/** What `preflight` learned about the binary it checked. */
export interface AcpPreflight {
  /** Added to this spawn's env. */
  env?: Record<string, string>
  /**
   * Reports what ACP itself does not carry (OpenCode 1.x): a usage limit, and a
   * compaction of its own. Started with the session, for the process's life;
   * returns its stop.
   */
  watchStatus?(
    onLimit: (notice: AcpLimitNotice) => void,
    onCompaction: (notice: AcpCompactionNotice) => void,
  ): () => void
  /** Replaces `args(cwd)` for this spawn. */
  args?: string[]
  /**
   * The config option that carries the model variant (`modelVariants` agents
   * only). Without one, a variant is read from an effort option the agent
   * reports, and otherwise stays part of the model id.
   */
  effortConfigId?: string | null
}

/** Per-session result of `prepareSession`. */
export interface AcpSessionPrep {
  /** The env the agent is spawned with. */
  env: Record<string, string>
  /** MCP server names, longest first, used to label flattened tool names. */
  mcpServerNames: string[]
  /**
   * True when a permission request for this tool is one of Switchboard's own
   * MCP tools and may be allowed without a second prompt (the Switchboard
   * MCP server shows its own card). Only called when our server is registered.
   */
  autoAllowSwitchboardTool(toolName: string, mode: RuntimeMode, request: RequestPermissionRequest): boolean
  /** How a tool name shows on an approval card. */
  displayToolName(toolName: string): string
}

/** A permission request as the launch config reads it, in place of what the agent calls it. */
export interface AcpPermissionReading {
  /** The agent's tool, or null when the request does not name one the config can trust. */
  tool: string | null
  /** Shown on the card. */
  name: string
  /** `read` and `edit` are the only kinds a mode may allow by itself. */
  kind: 'read' | 'edit' | 'other'
  /** The absolute paths an edit touches. */
  paths: string[]
}

export interface AcpLaunchConfig {
  readonly provider: AcpProviderKind
  /** Human name used in errors and logs ("OpenCode", "Gemini CLI"). */
  readonly label: string
  /** Error shown when the binary is missing; carries the install hint. */
  readonly notFoundMessage: string
  /** Added to an error the agent answers with "authentication required". */
  readonly signInHint: string
  /** What to say instead when the refused credential is the account's own (`envKeys`), which no login repairs. */
  ownKeyHint?(envKeys: string[]): string | null
  readonly modes: AcpModeStrategy
  /** Logged as a warning when `initialize` does not advertise one of them. */
  readonly expectedCapabilities: readonly AcpExpectedCapability[]
  /**
   * Absolute path of the agent binary, or null when not installed. Agents
   * whose launch comes from the account (local commands) read it from
   * `instanceId`; without one they answer null.
   */
  findBinary(instanceId?: string | null): string | null
  /** Arguments that start the agent's ACP server on stdio. */
  args(cwd: string, instanceId?: string | null): string[]
  /** Folder to start the agent in, when the account names one; else the chat's folder. */
  spawnCwd?(instanceId?: string | null): string | null
  /** Spawn env: login shell env, process env, then the instance overlay. */
  buildEnv(overlay: Record<string, string>): Record<string, string>
  /**
   * Runs before any session state exists; throws to refuse the binary. What it
   * returns overrides `args` and names the effort config option for this binary.
   */
  preflight?(binPath: string, env: Record<string, string>, cwd: string): Promise<AcpPreflight | void>
  /** Reads the agent's own config to finish the env and permission rules. */
  prepareSession?(input: {
    cwd: string
    env: Record<string, string>
    runtimeMode: RuntimeMode
    switchboardMcp: boolean
    switchboardMcpToolNames?: ReadonlySet<string> | null
  }): Promise<AcpSessionPrep>
  /** The file requests `initialize` offers; both when unset. */
  readonly clientFs?: { readTextFile: boolean; writeTextFile: boolean }
  /**
   * The auth method to `authenticate` with before the first session, sent only
   * when `initialize` lists it. Unset or undefined: no `authenticate`.
   */
  authMethodId?(env: Record<string, string>): string | undefined
  /** Read models from the `category: model` config option even when the agent also sends `models`. */
  readonly modelsFromConfig?: boolean
  /** Label for a catalog model in the picker. */
  modelLabel(model: AcpModelInfo): string
  /**
   * Model variants the agent reports in `session/set_model`'s `_meta`
   * (OpenCode only), or null.
   */
  modelVariants?(meta: unknown): { modelId?: string; variant: string; availableVariants: string[] } | null
  /** Called once, after the first prompt of a session is dispatched. */
  onFirstPrompt?(input: { sessionId: string; message: string; session: ProviderSession }): Promise<void>
  /**
   * True when this agent steers a running turn by accepting another
   * `session/prompt` mid-turn (gated on `initialize`'s `agentInfo.version`).
   */
  steersWithPrompt?(init: InitializeResponse): boolean
  /**
   * Steer with the `_session/steering` extension instead of a second
   * `session/prompt`, which this agent takes as a cancel of the running one.
   */
  readonly steerRequest?: boolean
  /** Resume with `session/load` when the agent has no `session/resume`; the history it replays is dropped. */
  readonly resumeWithLoad?: boolean
  /** Config options held at one value: set at the start (which fails when that is refused) and again when they change. */
  readonly pinnedOptions?: Readonly<Record<string, string>>
  /**
   * True for a tool call the agent must have asked about. One that finished
   * without asking stops the agent: it no longer follows the chat's mode.
   */
  mustAsk?(call: { title?: string | null; kind?: string | null; rawInput?: unknown }): boolean
  /** Reads a permission request for the policy, for an agent whose tool kinds cannot be trusted. */
  readPermission?(request: RequestPermissionRequest, cwd: string): AcpPermissionReading
  /** Why this message may not be sent (a command that changes the agent's permissions), or null. */
  refuseMessage?(message: string): string | null
  /** True for an agent command left out of the slash menu. */
  hidesCommand?(name: string): boolean
  /**
   * Send a steer while the agent's reply streams instead of holding it until
   * `usage_update` (OpenCode, which reads it at its next step).
   */
  readonly steerMidReply?: boolean
  /**
   * The agent compacts on the prompt `/compact` (OpenCode summarizes the
   * session). Its turn shows one compaction row instead of the summary text,
   * and messages sent meanwhile queue rather than steer into it.
   */
  readonly compactCommand?: boolean
  /**
   * Classify a failed prompt's error as a usage limit or full context window
   * (e.g. Antigravity quota errors, reading the reset time from `agy usage --json`).
   */
  classifyPromptError?(input: {
    error: unknown
    message: string
    instanceId?: string
    model?: string
    binPath: string
    env: Record<string, string>
  }): Promise<TurnLimit | null> | TurnLimit | null
}

/**
 * The `initialize` request: who we are, and which file requests we answer
 * (none for a client that serves no files, such as a model probe).
 */
export function acpInitializeRequest(config: AcpLaunchConfig, servesFiles: boolean): InitializeRequest {
  const fs = config.clientFs ?? { readTextFile: true, writeTextFile: true }
  return {
    protocolVersion: PROTOCOL_VERSION,
    clientInfo: { name: 'switchboard', title: 'Switchboard', version: appVersion() },
    clientCapabilities: {
      fs: servesFiles ? fs : { readTextFile: false, writeTextFile: false },
    },
  }
}
