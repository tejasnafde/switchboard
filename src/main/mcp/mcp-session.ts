/**
 * One MCP client connection, speaking the protocol's JSON-RPC subset a tool
 * server needs: `initialize`, `ping`, `tools/list`, `tools/call` and
 * `notifications/cancelled`. Transport-free: the socket server feeds it parsed
 * messages and hands it a `send`.
 *
 * Hand-rolled because `@modelcontextprotocol/sdk` is only a transitive
 * dependency here, and five methods do not justify declaring one.
 */
import { createMainLogger } from '../logger'

const log = createMainLogger('mcp:session')

/**
 * How often a call still running reports progress. OpenCode calls MCP tools
 * with a timeout (30s by default) that progress resets, and is not
 * configurable over ACP otherwise. No call waits on an approval card any more,
 * but a create in full access makes several host calls with no card and can
 * pass 30 seconds on a slow host.
 */
const PROGRESS_INTERVAL_MS = 10_000

/** Newest first. A client asking for one of these gets it echoed back. */
export const MCP_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const

export interface McpToolResult {
  content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>
  isError?: boolean
}

export interface McpToolAnnotations {
  title?: string
  readOnlyHint: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

export interface McpToolCallContext {
  /** Aborted when the client cancels the call or the connection closes. */
  signal: AbortSignal
}

export interface McpTool {
  name: string
  description: string
  inputSchema: {
    type: 'object'
    properties: Record<string, unknown>
    required?: string[]
    additionalProperties?: boolean
  }
  annotations: McpToolAnnotations
  call(args: Record<string, unknown>, ctx: McpToolCallContext): Promise<McpToolResult>
}

export function toolText(text: string, isError = false): McpToolResult {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) }
}

type JsonRpcId = string | number

interface JsonRpcMessage {
  jsonrpc?: string
  id?: JsonRpcId | null
  method?: string
  params?: unknown
}

export interface McpSessionOptions {
  serverName: string
  serverVersion: string
  instructions?: string
  tools: readonly McpTool[]
  send(message: unknown): void
  progressIntervalMs?: number
}

/**
 * One tool per name, the first kept. A call always ran the first, but the list
 * sent both, and Antigravity refuses every turn on a server that lists a name
 * twice ("tool name conflict").
 */
function uniqueTools(tools: readonly McpTool[]): McpTool[] {
  const seen = new Set<string>()
  return tools.filter((tool) => {
    if (seen.has(tool.name)) {
      log.warn(`MCP tool ${tool.name} is listed twice; keeping the first`)
      return false
    }
    seen.add(tool.name)
    return true
  })
}

export class McpSession {
  private readonly inflight = new Map<JsonRpcId, AbortController>()
  private closed = false

  private readonly tools: readonly McpTool[]

  constructor(private readonly opts: McpSessionOptions) {
    this.tools = uniqueTools(opts.tools)
  }

  handle(raw: unknown): void {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      this.error(null, -32600, 'Invalid request')
      return
    }
    const msg = raw as JsonRpcMessage
    // A response to something we never send; nothing to do.
    if (typeof msg.method !== 'string') return
    const isRequest = msg.id !== undefined && msg.id !== null
    if (!isRequest) {
      this.notification(msg.method, msg.params)
      return
    }
    void this.request(msg.id as JsonRpcId, msg.method, msg.params)
  }

  /** The connection went away: abort every call still running. An approval card stays open. */
  close(): void {
    this.closed = true
    for (const controller of this.inflight.values()) controller.abort()
    this.inflight.clear()
  }

  private notification(method: string, params: unknown): void {
    if (method === 'notifications/cancelled') {
      const requestId = (params as { requestId?: JsonRpcId } | undefined)?.requestId
      if (requestId === undefined) return
      const controller = this.inflight.get(requestId)
      if (controller) {
        log.info(`client cancelled tool call ${String(requestId)}`)
        controller.abort()
      }
    }
    // notifications/initialized and anything else carry nothing we act on.
  }

  private async request(id: JsonRpcId, method: string, params: unknown): Promise<void> {
    switch (method) {
      case 'initialize': {
        const asked = (params as { protocolVersion?: unknown } | undefined)?.protocolVersion
        const protocolVersion = MCP_PROTOCOL_VERSIONS.find((v) => v === asked) ?? MCP_PROTOCOL_VERSIONS[0]
        this.result(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: this.opts.serverName, version: this.opts.serverVersion },
          ...(this.opts.instructions ? { instructions: this.opts.instructions } : {}),
        })
        return
      }
      case 'ping':
        this.result(id, {})
        return
      case 'tools/list':
        this.result(id, {
          tools: this.tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
            annotations: t.annotations,
          })),
        })
        return
      case 'tools/call':
        await this.callTool(id, params)
        return
      default:
        this.error(id, -32601, `Method not found: ${method}`)
    }
  }

  private async callTool(id: JsonRpcId, params: unknown): Promise<void> {
    const p = (params ?? {}) as { name?: unknown; arguments?: unknown; _meta?: { progressToken?: unknown } }
    const tool = this.tools.find((t) => t.name === p.name)
    if (!tool) {
      this.error(id, -32602, `Unknown tool: ${String(p.name)}`)
      return
    }
    const args =
      p.arguments && typeof p.arguments === 'object' && !Array.isArray(p.arguments)
        ? (p.arguments as Record<string, unknown>)
        : {}
    const controller = new AbortController()
    this.inflight.set(id, controller)
    const progressToken = p._meta?.progressToken
    let progress = 0
    const keepalive =
      typeof progressToken === 'string' || typeof progressToken === 'number'
        ? setInterval(() => {
            if (this.closed || controller.signal.aborted) return
            this.opts.send({
              jsonrpc: '2.0',
              method: 'notifications/progress',
              params: { progressToken, progress: ++progress, message: 'Waiting on Switchboard' },
            })
          }, this.opts.progressIntervalMs ?? PROGRESS_INTERVAL_MS)
        : null
    keepalive?.unref?.()
    let result: McpToolResult
    try {
      result = await tool.call(args, { signal: controller.signal })
    } catch (err) {
      // Tools report refusals as results. A throw is a bug, and the model
      // still gets words it can act on rather than a transport error.
      log.error(`tool ${tool.name} threw`, err)
      result = toolText(
        `Switchboard could not run ${tool.name}: ${err instanceof Error ? err.message : String(err)}`,
        true,
      )
    } finally {
      if (keepalive) clearInterval(keepalive)
      this.inflight.delete(id)
    }
    // A cancelled request gets no response, per the protocol.
    if (controller.signal.aborted) return
    this.result(id, result)
  }

  private result(id: JsonRpcId, result: unknown): void {
    if (this.closed) return
    this.opts.send({ jsonrpc: '2.0', id, result })
  }

  private error(id: JsonRpcId | null, code: number, message: string): void {
    if (this.closed) return
    this.opts.send({ jsonrpc: '2.0', id, error: { code, message } })
  }
}
