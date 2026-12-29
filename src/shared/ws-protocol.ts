/**
 * Wire frames for the remote boundary (JSON codec): invoke → req/res
 * (correlated by id), send → snd, push → evt.
 *
 * Three concerns beyond plain RPC, all driven by the phone case:
 *
 *  - **Liveness.** A mobile socket dies without a FIN (carrier NAT rebind,
 *    radio off, OS suspend). Both ends still believe they are connected until
 *    something times out 30s later. `ping`/`pong` make that detectable in
 *    seconds.
 *  - **Resume.** `evt` frames carry a monotonic `seq`. A client that reconnects
 *    sends `hello { since }` and the server replays what it missed, so a
 *    backgrounded phone does not end up with a permanent hole in its
 *    transcript.
 *  - **Epoch.** The server mints a random `epoch` at startup. A restarted
 *    server resets `seq` to 0, so without this a client holding a high `since`
 *    would silently discard every subsequent event. A changed epoch means
 *    "start over".
 */
import { decodeClientCapabilities } from './client-capabilities'
import { parseDeviceIdentity, type DeviceIdentity } from './device-identity'
import { isDeviceScope, type DeviceScope } from './device-auth'
import { parseMachineDescriptor, type MachineDescriptor } from './project-anchor'
import { parseEcPublicKeyJwk, type EcPublicKeyJwk, type PendingBrowserApprovalNotice } from './web-auth'

/**
 * Channels excluded from the replay buffer. Terminal output is high-volume and
 * re-seeds itself on reattach, so buffering it evicts provider events that
 * cannot be recovered, and replaying it repaints output the user has seen.
 *
 * SERVER-TO-CLIENT names only, since those are the ones that travel as `evt`.
 * Do NOT add `terminal:data`: that is the client-to-server keystroke channel,
 * sent as `snd`, so listing it excludes nothing while pty output pours in.
 */
export const NON_REPLAYABLE_EVENT_CHANNELS: ReadonlySet<string> = new Set(['terminal:output', 'terminal:exit'])

export const BACKEND_CAPABILITIES = [
  /** `app:snooze-conversation`, `app:unsnooze-conversation`, `app:mark-woke-seen` and `app:conversation-snoozed` (`shared/chat-snooze.ts`). */
  'chat_snooze_v1',
  /** `app:get-snooze-presets`, `app:set-snooze-presets` and `app:snooze-presets-changed` (`CHAT_SNOOZE_PRESETS_CAPABILITY`). */
  'chat_snooze_presets_v1',
  'durable_turn_origin',
  'atomic_user_turn_v1',
  'worktree_creation_v1',
  'conversation_fork_v1',
  /** submitUserTurn honours `delivery: 'queue'` (held until the running turn ends). */
  'turn_queue_v1',
  /** `ProviderChannels.GET_PENDING_REQUESTS` returns a thread's still-open
   *  approval/question/plan cards, so a client can recover them after a
   *  resume gap instead of waiting on a card that will never re-arrive. */
  'pending_requests_v1',
  'history_window_v1',
  /** `load-session-by-id` with `imageRefs: true` sends `MessageImage.ref`
   *  instead of base64; `app:load-history-image` serves the bytes. */
  'history_image_refs_v1',
  /** `app:load-reply-image` serves a picture file a reply points at
   *  (`REPLY_IMAGES_CAPABILITY` in shared/reply-images). */
  'reply_images_v1',
  /** `load-session-by-id` with `toolPreviews: true` shortens long tool calls
   *  (`ToolCall.preview`); `app:load-tool-call` serves one in full. */
  'history_tool_previews_v1',
  /** `load-session-by-id` with `reasoning: true` keeps the agent's thinking
   *  rows (`ChatMessage.reasoning`); without it they are left out, so an older
   *  client never shows thinking as a reply (`HISTORY_REASONING_CAPABILITY`). */
  'history_reasoning_v1',
  /** `HtmlLiveChannels` LOAD / UPDATE / OPEN_ON_DESKTOP: the still image of
   *  an ```html-live block, keyed by its source hash (`HTML_LIVE_CAPABILITY`). */
  'html_live_images_v1',
  /** Both hosts answer application ping frames. WsHost also sends periodic pings. */
  'heartbeat_v1',
  /** A queued message is announced (`turn.queued` / `turn.dequeued`), listed
   *  by `ProviderChannels.LIST_QUEUED_TURNS`, and can be sent into the running
   *  turn now (`PROMOTE_QUEUED_TURN`) or taken back (`CANCEL_QUEUED_TURN`). */
  'turn_queue_controls_v1',
  /** `hello { since, epoch }` is answered with a replay of missed events or
   *  `gap`. TcpHost lacked it, so an IAP client that sees no such capability
   *  must re-seed on every reconnect. */
  'event_replay_v1',
  /** A chat-scoped device (a phone) may approve an agent's pull request write
   *  card (`HOST_WRITE_PHONE_APPROVAL_CAPABILITY` in shared/host-write-phone).
   *  Without it the backend refuses, so the phone offers Deny only. */
  'agent_host_write_phone_approval_v1',
  /** An agent's approval card has no time limit, and its answer reaches the
   *  agent as a later turn; a response may carry `quiet` (approve or deny
   *  without waking it). `AGENT_ASYNC_APPROVAL_CAPABILITY` in
   *  shared/agent-approval-cards. */
  'agent_async_approval_v1',
  /** A fork can send a summary back to its parent (`FORK_MERGE_BACK_CAPABILITY`
   *  in shared/merge-back): the `provider:merge-back-*` channels and the
   *  `merge-back.row` event. */
  'fork_merge_back_v1',
  /** `worktree-creation:create` honours `checkout.existingBranch`: check out a
   *  local or fetched branch (a PR head) instead of making a fresh one. An
   *  older backend drops the field and makes a fresh branch. */
  'worktree_existing_branch_v1',
  /** The backend records the `device` identity on `auth` and lets a re-paired
   *  install replace its old session (`DEVICE_IDENTITY_CAPABILITY` in
   *  shared/device-identity). Phones send it regardless; an older backend
   *  drops it. */
  'device_identity_v1',
  /** `project-clone:*`: clone a project from its git remote into the
   *  backend's projects folder and take copied ignored files
   *  (`PROJECT_CLONE_CAPABILITY` in shared/project-clone). */
  'project_clone_v1',
  /** `project-clone:clone` honours `path`, a target folder other than
   *  `~/projects/<name>` (`PROJECT_CLONE_FOLDER_CAPABILITY`). An older backend
   *  drops the field, so the desktop refuses a custom folder without it. */
  'project_clone_folder_v1',
  /** `provider:limit-resume-*` and `limit-resume.changed`: a chat's Limited
   *  row with Resume now and Cancel auto-resume (`LIMIT_AUTO_RESUME_CAPABILITY`
   *  in shared/limit-resume). With the flag off, get answers `none`. */
  'limit_auto_resume_v1',
  /** `provider:limit-resume-outlook`: the line under a chat's limit row, will it
   *  resume by itself or why not (`LIMIT_OUTLOOK_CAPABILITY` in shared/limit-resume). */
  'limit_outlook_v1',
  /** `prompt.suggestion` events: the suggested next prompt, shown as a chip above
   *  the phone composer (`PROMPT_SUGGESTION_CAPABILITY` in shared/prompt-suggestion). */
  'prompt_suggestion_v1',
  /** A device the desktop granted `pr-write` may reply, resolve, comment and
   *  review on a pull request, each write carrying the digest of the sheet it
   *  showed (`PR_WRITE_SCOPE_CAPABILITY` in shared/pull-request-phone-writes). */
  'pr_write_scope_v1',
  /** `app:upload-attachment` saves a phone's file and answers its path
   *  (`ATTACHMENT_UPLOAD_CAPABILITY` in shared/attachments). */
  'attachment_upload_v1',
  /** The backend answers `hub-remote:*` (`HubRemoteChannels`) to a session
   *  holding `hub` or `admin`, and the server token's auth frame may narrow it
   *  to `scopes: ['hub']`. Starting a child is gated by `hub_remote_children`
   *  on this machine; `hub-remote:describe` answers with the flag off too. */
  'hub_remote_child_v1',
  /** `hub-remote:start-child` starts a child for a hub on another machine
   *  (`HubStarter.startRemote`): parent stub, clone, fetch, worktree, session. */
  'hub_remote_start_v1',
  /** `hub-remote:outbox-pull` and `hub-remote:outbox-ack`: what a child here
   *  sends its parent on another machine waits in `hub_outbox` until that
   *  desktop pulls and acks it; `hub-remote:outbox` says something waits. */
  'hub_remote_outbox_v1',
  /** `hub-remote:view`, `read-child`, `deliver`, `interrupt`, `stop`, `move`
   *  and `stop-all` act on a child here of that desktop's parent stub only;
   *  `hub-remote:children-changed` says which stubs changed. */
  'hub_remote_control_v1',
  /** `git:diff-stat` answers a phone, so the phones' chat Details sheet
   *  shows its button (`DETAILS_SHEET_CAPABILITY` in shared/chat-details). */
  'details_sheet_v1',
  /** The phones' Settle and its Undo (`CHAT_SETTLE_CAPABILITY` in shared/chat-settle). */
  'chat_settle_v1',
  /** `provider:subagent-tree` answers a chat's subagent tree, read-only
   *  (`SUBAGENT_TREE_CAPABILITY` in shared/subagent-tree). */
  'subagent_tree_v1',
] as const

export function isReplayableEventChannel(channel: string): boolean {
  return !NON_REPLAYABLE_EVENT_CHANNELS.has(channel)
}

export type WsFrame =
  | { k: 'req'; id: number; ch: string; args: unknown[] }
  | { k: 'res'; id: number; ok: true; result: unknown }
  | { k: 'res'; id: number; ok: false; error: string }
  | { k: 'snd'; ch: string; args: unknown[] }
  /** `seq` is absent on non-replayable channels - there is nothing to resume. */
  | { k: 'evt'; ch: string; args: unknown[]; seq?: number }
  /**
   * Client → server, first frame after open. Requests replay from `since`.
   * `capabilities` is what this client reads (`shared/client-capabilities`);
   * a gated event goes only to a connection that names it. An older client
   * sends none, which is why a new event must be gated rather than assumed.
   */
  | { k: 'hello'; since?: number; epoch?: string; capabilities?: string[] }
  /**
   * Server → client, answering `hello`. `gap` means the requested `since` had
   * already been evicted (or the epoch changed), so the client must re-seed
   * rather than assume continuity.
   */
  | {
      k: 'ready'
      epoch: string
      seq: number
      replayed: number
      gap: boolean
      capabilities?: string[]
      machine?: MachineDescriptor
    }
  | { k: 'ping'; t: number }
  | { k: 'pong'; t: number }
  /**
   * Server -> client challenge for browser key-bound ticket auth.
   * Sent immediately on open by the dedicated browser-facing WsHost listener.
   */
  | { k: 'challenge'; nonce: string; machineId: string }
  /**
   * Credential, in a frame rather than the URL: a query string lands in proxy
   * logs and process listings. `pairing` is the one-time QR code, exchanged
   * once for a `session`, which every later connect presents. `device` is the
   * phone's identity (shared/device-identity), on the pair and every session
   * auth. `scopes` narrows the server token (the hub client asks for
   * `['hub']`); a device session or a pairing ignores it. An older backend
   * drops it and grants the token's full set, so the client checks `authed`.
   *
   * Web browsers send `webTicket` + `browserPublicKeyJwk` + `challengeSig`
   * answering the server's `challenge` frame.
   */
  | {
      k: 'auth'
      session?: string
      pairing?: string
      label?: string
      device?: DeviceIdentity
      scopes?: DeviceScope[]
      webTicket?: string
      browserPublicKeyJwk?: EcPublicKeyJwk
      challengeSig?: string
    }
  /** Verdict. `session` carries the minted token on a pairing exchange, which
   *  is the only time it is transmitted. Web ticket auth returns `sessionExpiresAt`
   *  and a fresh `nextChallenge` for in-place re-authentication before expiry. */
  | {
      k: 'authed'
      ok: true
      session?: string
      scopes: string[]
      sessionExpiresAt?: number
      nextChallenge?: string
    }
  | {
      k: 'authed'
      ok: false
      error: string
      pendingApproval?: PendingBrowserApprovalNotice
    }

export function encodeFrame(frame: WsFrame): string {
  return JSON.stringify(frame)
}

function isArgs(value: unknown): value is unknown[] {
  return Array.isArray(value)
}

/**
 * Parse a wire frame; null for anything malformed. Validates shape, not just
 * `k`: a blind cast let `{k:'req'}` reach a handler as `handler(...undefined)`
 * and throw deep in application code instead of being rejected at the edge.
 */
export function decodeFrame(data: string): WsFrame | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(data)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const frame = parsed as Record<string, unknown>
  switch (frame.k) {
    case 'req':
      if (typeof frame.id !== 'number' || typeof frame.ch !== 'string' || !isArgs(frame.args)) return null
      return { k: 'req', id: frame.id, ch: frame.ch, args: frame.args }
    case 'res': {
      if (typeof frame.id !== 'number') return null
      if (frame.ok === true) return { k: 'res', id: frame.id, ok: true, result: frame.result }
      if (frame.ok === false && typeof frame.error === 'string')
        return { k: 'res', id: frame.id, ok: false, error: frame.error }
      return null
    }
    case 'snd':
      if (typeof frame.ch !== 'string' || !isArgs(frame.args)) return null
      return { k: 'snd', ch: frame.ch, args: frame.args }
    case 'evt': {
      if (typeof frame.ch !== 'string' || !isArgs(frame.args)) return null
      const seq = typeof frame.seq === 'number' ? frame.seq : undefined
      return { k: 'evt', ch: frame.ch, args: frame.args, seq }
    }
    case 'hello': {
      const since = typeof frame.since === 'number' ? frame.since : undefined
      const epoch = typeof frame.epoch === 'string' ? frame.epoch : undefined
      // A malformed list reads as none, like an older client: never drop the
      // frame for it, or a resume would be refused over a cosmetic field.
      const capabilities = decodeClientCapabilities(frame.capabilities)
      return { k: 'hello', since, epoch, capabilities }
    }
    case 'ready':
      if (
        typeof frame.epoch !== 'string' ||
        typeof frame.seq !== 'number' ||
        typeof frame.replayed !== 'number' ||
        typeof frame.gap !== 'boolean'
      )
        return null
      if (
        frame.capabilities !== undefined &&
        (!Array.isArray(frame.capabilities) || frame.capabilities.some((item) => typeof item !== 'string'))
      )
        return null
      const machine = parseMachineDescriptor(frame.machine) ?? undefined
      return {
        k: 'ready',
        epoch: frame.epoch,
        seq: frame.seq,
        replayed: frame.replayed,
        gap: frame.gap,
        capabilities: frame.capabilities as string[] | undefined,
        ...(machine ? { machine } : {}),
      }
    case 'ping':
      if (typeof frame.t !== 'number') return null
      return { k: 'ping', t: frame.t }
    case 'pong':
      if (typeof frame.t !== 'number') return null
      return { k: 'pong', t: frame.t }
    case 'challenge':
      if (typeof frame.nonce !== 'string' || !frame.nonce || typeof frame.machineId !== 'string' || !frame.machineId)
        return null
      return { k: 'challenge', nonce: frame.nonce, machineId: frame.machineId }
    case 'auth': {
      const session = typeof frame.session === 'string' ? frame.session : undefined
      const pairing = typeof frame.pairing === 'string' ? frame.pairing : undefined
      const label = typeof frame.label === 'string' ? frame.label : undefined
      const webTicket = typeof frame.webTicket === 'string' ? frame.webTicket : undefined
      const browserPublicKeyJwk = parseEcPublicKeyJwk(frame.browserPublicKeyJwk) ?? undefined
      const challengeSig = typeof frame.challengeSig === 'string' ? frame.challengeSig : undefined
      const hasWebAuth = Boolean(webTicket && browserPublicKeyJwk && challengeSig)
      // Neither credential is malformed, not anonymous: letting it through
      // would make the auth step optional.
      if (!session && !pairing && !hasWebAuth) return null
      // A malformed identity is dropped, not fatal: it is display data, and
      // refusing the credential over it would lock a phone out.
      const device = parseDeviceIdentity(frame.device) ?? undefined
      // Unknown names are dropped, not fatal: a newer client may ask for a
      // scope this backend does not know, and narrowing only ever takes away.
      // A malformed value narrows to nothing, so it can never widen the grant.
      const scopes =
        frame.scopes === undefined ? undefined : Array.isArray(frame.scopes) ? frame.scopes.filter(isDeviceScope) : []
      return {
        k: 'auth',
        session,
        pairing,
        label,
        ...(device ? { device } : {}),
        ...(scopes ? { scopes } : {}),
        ...(hasWebAuth ? { webTicket, browserPublicKeyJwk, challengeSig } : {}),
      }
    }
    case 'authed': {
      if (frame.ok === true) {
        if (!Array.isArray(frame.scopes) || frame.scopes.some((x) => typeof x !== 'string')) return null
        const sessionExpiresAt = typeof frame.sessionExpiresAt === 'number' ? frame.sessionExpiresAt : undefined
        const nextChallenge =
          typeof frame.nextChallenge === 'string' && frame.nextChallenge ? frame.nextChallenge : undefined
        return {
          k: 'authed',
          ok: true,
          session: typeof frame.session === 'string' ? frame.session : undefined,
          scopes: frame.scopes as string[],
          ...(sessionExpiresAt !== undefined ? { sessionExpiresAt } : {}),
          ...(nextChallenge !== undefined ? { nextChallenge } : {}),
        }
      }
      if (frame.ok === false && typeof frame.error === 'string') {
        const rawPending = frame.pendingApproval
        let pendingApproval: PendingBrowserApprovalNotice | undefined
        if (rawPending && typeof rawPending === 'object' && !Array.isArray(rawPending)) {
          const p = rawPending as Record<string, unknown>
          if (
            typeof p.browserKeyId === 'string' &&
            typeof p.fingerprint === 'string' &&
            typeof p.expiresAt === 'number'
          ) {
            pendingApproval = {
              browserKeyId: p.browserKeyId,
              fingerprint: p.fingerprint,
              expiresAt: p.expiresAt,
            }
          }
        }
        return {
          k: 'authed',
          ok: false,
          error: frame.error,
          ...(pendingApproval ? { pendingApproval } : {}),
        }
      }
      return null
    }
    default:
      return null
  }
}
