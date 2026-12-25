/**
 * The client end of one ACP connection over an agent child's stdio.
 *
 * Built on the SDK's app API (`client().onRequest(...).connect(stream)`), which
 * replaced `ClientSideConnection` in SDK 2.x. It speaks stable ACP v1: every
 * agent we start answers `initialize` with protocol version 1 (OpenCode 1.18
 * does even when offered 2), and the SDK's v2 entry is a draft whose wire can
 * change in any release. The adapter, the catalog probe and the native-fork
 * runner all connect through here, so tests mock this module, not the SDK.
 */
import {
  client,
  type AgentCapabilities,
  type AuthenticateRequest,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ClientConnection,
  type ContentBlock,
  type InitializeRequest,
  type InitializeResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptResponse,
  type ReadTextFileRequest,
  type ReadTextFileResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type ResumeSessionRequest,
  type ResumeSessionResponse,
  type SessionNotification,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type SetSessionModeRequest,
  type WriteTextFileRequest,
  type WriteTextFileResponse,
} from '@agentclientprotocol/sdk'
import { Readable, Writable } from 'stream'

/** The ACP version this client speaks; an agent that answers another is logged. */
export const ACP_PROTOCOL_VERSION = PROTOCOL_VERSION

/**
 * Fields of unstable v1 features we read. The SDK validates requests the agent
 * sends us, never its replies, so these arrive even though the stable types
 * leave them out.
 */
export type AcpPromptResponse = PromptResponse & {
  usage?: {
    totalTokens?: number
    inputTokens?: number
    outputTokens?: number
    cachedReadTokens?: number | null
    cachedWriteTokens?: number | null
  } | null
}

/** Whether `initialize` advertised `session/fork` (an unstable v1 capability). */
export function advertisesFork(caps: AgentCapabilities | null | undefined): boolean {
  return Boolean((caps?.sessionCapabilities as { fork?: unknown } | null | undefined)?.fork)
}

/** What the agent can call back on us. A handler left out answers "method not found". */
export interface AcpClientHandlers {
  sessionUpdate(params: SessionNotification): Promise<void>
  requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse>
  readTextFile?(params: ReadTextFileRequest): Promise<ReadTextFileResponse>
  writeTextFile?(params: WriteTextFileRequest): Promise<WriteTextFileResponse>
}

export class AcpConnection {
  private readonly connection: ClientConnection

  constructor(handlers: AcpClientHandlers, stdin: Writable, stdout: Readable) {
    const app = client({ name: 'switchboard' })
      .onNotification(methods.client.session.update, ({ params }) => handlers.sessionUpdate(params))
      .onRequest(methods.client.session.requestPermission, ({ params }) => handlers.requestPermission(params))
    const { readTextFile, writeTextFile } = handlers
    if (readTextFile) app.onRequest(methods.client.fs.readTextFile, ({ params }) => readTextFile(params))
    if (writeTextFile) app.onRequest(methods.client.fs.writeTextFile, ({ params }) => writeTextFile(params))
    this.connection = app.connect(
      ndJsonStream(
        Writable.toWeb(stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(stdout) as ReadableStream<Uint8Array>,
      ),
    )
  }

  initialize(params: InitializeRequest): Promise<InitializeResponse> {
    return this.connection.agent.request(methods.agent.initialize, params)
  }

  async authenticate(params: AuthenticateRequest): Promise<void> {
    await this.connection.agent.request(methods.agent.authenticate, params)
  }

  newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    return this.connection.agent.request(methods.agent.session.new, params)
  }

  resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
    return this.connection.agent.request(methods.agent.session.resume, params)
  }

  loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
    return this.connection.agent.request(methods.agent.session.load, params)
  }

  prompt(params: { sessionId: string; prompt: ContentBlock[] }): Promise<AcpPromptResponse> {
    return this.connection.agent.request(methods.agent.session.prompt, params)
  }

  cancel(params: { sessionId: string }): Promise<void> {
    return this.connection.agent.notify(methods.agent.session.cancel, params)
  }

  async setSessionMode(params: SetSessionModeRequest): Promise<void> {
    await this.connection.agent.request(methods.agent.session.setMode, params)
  }

  setSessionConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse> {
    return this.connection.agent.request(methods.agent.session.setConfigOption, params)
  }

  /** A method the stable schema does not type (`session/set_model`, `session/fork`). Not validated. */
  request<Response>(method: string, params: Record<string, unknown>): Promise<Response> {
    return this.connection.agent.request<Response>(method, params)
  }

  close(): void {
    this.connection.close()
  }
}
