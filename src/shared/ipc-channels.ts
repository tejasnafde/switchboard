/**
 * Type-safe IPC channel definitions.
 * Both main and renderer import from here - single source of truth.
 */

export const TerminalChannels = {
  CREATE: 'terminal:create',
  DATA: 'terminal:data',
  RESIZE: 'terminal:resize',
  KILL: 'terminal:kill',
  OUTPUT: 'terminal:output',
  EXIT: 'terminal:exit',
} as const

export const AppChannels = {
  OPEN_FOLDER: 'app:open-folder',
  SCAN_SESSIONS: 'app:scan-sessions',
  IMPORT_SESSION: 'app:import-session',
  GET_PROJECTS: 'app:get-projects',
  CREATE_CONVERSATION: 'app:create-conversation',
  LOAD_SESSION: 'app:load-session',
  SAVE_MESSAGE: 'app:save-message',
  SET_FILE_DIFF_STATUS: 'app:set-file-diff-status',
  RENAME_CONVERSATION: 'app:rename-conversation',
  /** (id) → { ok, reason? }: ask a model to write this chat's title again, from the chat as it stands. */
  REGENERATE_CONVERSATION_TITLE: 'app:regenerate-conversation-title',
  GET_CONVERSATIONS: 'app:get-conversations',
  SET_VIBRANCY: 'app:set-vibrancy',
  SAVE_SESSION_LAYOUT: 'app:save-session-layout',
  GET_SESSION_LAYOUT: 'app:get-session-layout',
  GET_LAUNCH_CONFIG: 'app:get-launch-config',
  SAVE_LAUNCH_CONFIG: 'app:save-launch-config',
  SEARCH_MESSAGES: 'app:search-messages',
  ARCHIVE_CONVERSATION: 'app:archive-conversation',
  UNARCHIVE_CONVERSATION: 'app:unarchive-conversation',
  GET_ARCHIVED_CONVERSATIONS: 'app:get-archived-conversations',
  /** (id) → { ok, settledAt }: take a finished chat out of Recents' "Done recently". */
  SETTLE_CONVERSATION: 'app:settle-conversation',
  UNSETTLE_CONVERSATION: 'app:unsettle-conversation',
  /** backend → clients push: `ConversationSettledEvent` after a settle, an unsettle or a merged PR's settle. */
  CONVERSATION_SETTLED: 'app:conversation-settled',
  /** backend → clients push: `ConversationTitledEvent` whenever a chat's title changes, and while one is being written. */
  CONVERSATION_TITLED: 'app:conversation-titled',
  /** (id, SnoozeRequest) → SnoozeResult: hide a chat from Recents until a time or a PR event (`shared/chat-snooze.ts`). */
  SNOOZE_CONVERSATION: 'app:snooze-conversation',
  /** (id, expectRev?) → { ok, rev? }: Wake and Undo. Ends the snooze with no Woke marker; `rev` is the revision after it. */
  UNSNOOZE_CONVERSATION: 'app:unsnooze-conversation',
  /** (id) → { ok }: the user opened a woken chat; drop its Woke marker. */
  MARK_WOKE_SEEN: 'app:mark-woke-seen',
  /** backend → clients push: `ConversationSnoozedEvent` after every snooze change, from any client or the timer. */
  CONVERSATION_SNOOZED: 'app:conversation-snoozed',
  /** () → SnoozePresetSpec[]: the Snooze menu presets (`chats.snoozePresets`), the defaults when unset or unusable. */
  GET_SNOOZE_PRESETS: 'app:get-snooze-presets',
  /** (specs) → SnoozePresetsResult: replace the list; refused unless every entry is a preset, 1 to 8. */
  SET_SNOOZE_PRESETS: 'app:set-snooze-presets',
  /** backend → clients push: `SnoozePresetsChangedEvent` after a write that changed the list. */
  SNOOZE_PRESETS_CHANGED: 'app:snooze-presets-changed',
  EXPORT_MARKDOWN: 'app:export-markdown',
  SAVE_IMAGE: 'app:save-image',
  LOAD_SESSION_BY_ID: 'app:load-session-by-id',
  LOAD_HISTORY_IMAGE: 'app:load-history-image',
  /** (conversationId, path, heldVersion?) → ReplyImageAnswer (shared/reply-images.ts). */
  LOAD_REPLY_IMAGE: 'app:load-reply-image',
  LOAD_TOOL_CALL: 'app:load-tool-call',
  ATTACH_TO_THREAD: 'app:attach-to-thread',
  GET_CONVERSATION_RUNTIME_MODE: 'app:get-conversation-runtime-mode',
  SET_CONVERSATION_RUNTIME_MODE: 'app:set-conversation-runtime-mode',
  /** Per-conversation Follow-chip setting (`FollowSuggestionMode`). */
  SET_CONVERSATION_FOLLOW_SUGGESTIONS: 'app:set-conversation-follow-suggestions',
  /** Read by the branch picker, which offers "Turn back on" while the chip is off. */
  GET_CONVERSATION_FOLLOW_SUGGESTIONS: 'app:get-conversation-follow-suggestions',
  DISMISS_CONVERSATION_FOLLOW_NOTICE: 'app:dismiss-conversation-follow-notice',
  GET_CONVERSATION_PROVIDER_INSTANCE_ID: 'app:get-conversation-provider-instance-id',
  SET_CONVERSATION_PROVIDER_INSTANCE_ID: 'app:set-conversation-provider-instance-id',
  GET_CONVERSATION_MODEL: 'app:get-conversation-model',
  SET_CONVERSATION_MODEL: 'app:set-conversation-model',
  SET_CONVERSATION_REASONING_EFFORT: 'app:set-conversation-reasoning-effort',
  SET_CONVERSATION_PROVIDER_SELECTION: 'app:set-conversation-provider-selection',
  GET_CONVERSATION_PENDING_HANDOFF: 'app:get-conversation-pending-handoff',
  SET_CONVERSATION_PENDING_HANDOFF: 'app:set-conversation-pending-handoff',
  CHECK_FOR_UPDATES: 'app:check-for-updates',
  GET_UPDATE_STATUS: 'app:get-update-status',
  IS_SIGNED_BUILD: 'app:is-signed-build',
  /** The new version once after an upgrade, else null. */
  TAKE_UPDATED_NOTICE: 'app:take-updated-notice',
  RELAUNCH: 'app:relaunch',
  /** Desktop only: copy a composer attachment into `<userData>/attachments` (`main/attachments.ts`). */
  SAVE_ATTACHMENT: 'app:save-attachment',
  /** Phones: save uploaded bytes (`{ name, data }`, base64) as a composer attachment (`attachment_upload_v1`). */
  UPLOAD_ATTACHMENT: 'app:upload-attachment',
  /** Desktop only: entries in a folder dropped on the composer, or null. */
  FOLDER_ENTRY_COUNT: 'app:folder-entry-count',
  /** Desktop only: HEIC/HEIF bytes to JPEG bytes (`main/heic.ts`). */
  CONVERT_HEIC: 'app:convert-heic',
  /** Settings > About > Diagnostics: one JSON snapshot of the host (see shared/diagnostics-report.ts). */
  GET_DIAGNOSTICS: 'app:get-diagnostics',
  /** Triage an issue (`main/ipc/triage.ts`): `{ client }` → `TriagePrepared`. Desktop only, Labs flag `triage_issue`. */
  PREPARE_TRIAGE: 'app:prepare-triage',
  /** Reveal the main-process log directory in Finder / Explorer. */
  OPEN_LOGS_FOLDER: 'app:open-logs-folder',
  /** main → renderer push: status changes from electron-updater. */
  UPDATE_STATUS: 'app:update-status',
  // Workspaces (sidebar outer grouping above projects)
  WORKSPACE_LIST: 'app:workspace-list',
  WORKSPACE_CREATE: 'app:workspace-create',
  WORKSPACE_RENAME: 'app:workspace-rename',
  WORKSPACE_RECOLOR: 'app:workspace-recolor',
  WORKSPACE_DELETE: 'app:workspace-delete',
  WORKSPACE_REORDER: 'app:workspace-reorder',
  PROJECT_ORGANIZE: 'app:project-organize',
  FORK_CONVERSATION: 'app:fork-conversation',
  GET_CONVERSATION_FORK: 'app:get-conversation-fork',
  /** backend → renderer push: any client created or renamed a conversation. */
  CONVERSATIONS_CHANGED: 'app:conversations-changed',
  // Editor tabs persistence - open files survive app restart per session.
  /**
   * Update the worktree pointer on an existing conversation. Fired from
   * the branch picker's swap-cwd action when the user picks a branch
   * that already has a worktree on disk.
   */
  SET_CONVERSATION_WORKTREE: 'app:set-conversation-worktree',
  /** Add a project from an absolute directory path (remote add-project flow). */
  ADD_PROJECT_PATH: 'app:add-project-path',
  /** Remove a project from the sidebar (cascades its conversations + kanban cards). */
  REMOVE_PROJECT: 'app:remove-project',
  /** Rename a project's display name (path/PK unchanged). */
  RENAME_PROJECT: 'app:rename-project',
  /** (Re)start the mobile pairing endpoint from saved settings; returns status. */
  MOBILE_PAIRING_APPLY: 'mobile-pairing:apply',
  /** Current mobile pairing endpoint status without changing anything. */
  /** Mint a one-time pairing code for the QR. Replaces any unused one. */
  MOBILE_PAIRING_CODE: 'mobile-pairing:code',
  /** Paired devices, with the credential itself omitted. */
  MOBILE_DEVICES: 'mobile-pairing:devices',
  /** Revoke one device without disturbing the others. */
  MOBILE_DEVICE_REVOKE: 'mobile-pairing:revoke',
  /** Name a device on this computer, or clear the name with null. */
  MOBILE_DEVICE_RENAME: 'mobile-pairing:rename',
  /** `(id, allowed: boolean)`: grant or remove the `pr-write` scope. Admin, so a phone cannot grant itself. */
  MOBILE_DEVICE_PR_WRITE: 'mobile-pairing:set-pr-write',
  /** `()` -> `RemotePhoneStatus`: a remote machine's own phone listener (headless server only). */
  REMOTE_PHONE_STATUS: 'mobile-pairing:remote-status',
  /** `(config: RemotePhoneConfig)` -> `RemotePhoneStatus`. Saves on that machine and restarts its listener. */
  REMOTE_PHONE_CONFIGURE: 'mobile-pairing:remote-configure',
  /** `(label: string, address?: string)` -> `RemotePhonePairing`: a one-time code and the QR payload. */
  REMOTE_PHONE_PAIR: 'mobile-pairing:remote-pair',
  /** `()` -> the calling device's scopes now. Open: a phone reads its own grant. */
  DEVICE_SCOPES: 'device-session:scopes',
  /**
   * Run Google consent in a browser and return the credential blob for the
   * phone's QR. Desktop-only: the phone cannot complete this flow, which is the
   * whole reason the desktop mints on its behalf.
   */
  GOOGLE_MINT: 'mobile-pairing:google-mint',
  /** Whether an OAuth client is configured, and where it came from. */
  GOOGLE_CLIENT_STATUS: 'mobile-pairing:google-client-status',
  /** Save an OAuth client id/secret for minting. */
  GOOGLE_CLIENT_SET: 'mobile-pairing:google-client-set',
  /**
   * Key/value settings table shared by the desktop and the phone. Reads of the
   * device-credential rows (`ADMIN_ONLY_SETTING_FAMILIES`) need the admin scope.
   */
  SETTINGS_GET: 'settings:get',
  /**
   * Writes are gated per KEY as well as per channel: two of these rows decide
   * what a session may DO, so `isSettingWriteAllowed` refuses them to a
   * chat-scoped device even though the channel itself is open.
   */
  SETTINGS_SET: 'settings:set',
  /**
   * Per-project overrides of the settings in `SCOPABLE_SETTINGS`. The backend
   * owns the path normalisation, so every client lands on the same rows.
   * `settings:get` takes an optional project path as its second argument and
   * then answers with the effective value (override, else global).
   */
  SETTINGS_PROJECT_OVERRIDES: 'settings:project-overrides',
  SETTINGS_PROJECT_OVERRIDE_SET: 'settings:project-override-set',
  SETTINGS_PROJECT_OVERRIDE_REMOVE: 'settings:project-override-remove',
  /** Each Labs flag's `LabsFlagState` (`shared/labs.ts`): which env var forces it, and whether it is on. */
  LABS_STATE: 'settings:labs-state',
  /** External IPv4 addresses of this machine - mobile pairing QR host picker. */
  LAN_ADDRESSES: 'app:lan-addresses',
  /** Machine identity and sleep capability: `{ installId, label, alwaysOn, kind }`. */
  GET_MACHINE_DESCRIPTOR: 'app:get-machine-descriptor',
  /**
   * Record that a thread was read, and broadcast `thread.read` so every other
   * client drops its badge. Read state is the backend's, not each client's.
   */
  MARK_READ: 'app:mark-read',
} as const

/**
 * Project anchor links, Keep separate overrides, dismissed same-name suggestions,
 * and opt-in `.switchboard-project` UUID files (`shared/project-anchor.ts`).
 */
export const ProjectLinkChannels = {
  LIST_LINKS: 'projects:list-links',
  LINK_FOLDER: 'projects:link-folder',
  UNLINK_FOLDER: 'projects:unlink-folder',
  SET_GROUPING_OVERRIDE: 'projects:set-grouping-override',
  DISMISS_LINK_SUGGESTION: 'projects:dismiss-link-suggestion',
  WRITE_ANCHOR_FILE: 'projects:write-anchor-file',
} as const

/**
 * `settings.json` beside the settings DB (`shared/settings-file.ts`). Desktop
 * only: served on ipcMain, never to a phone or over a remote backend, since
 * the file is on the machine the window runs on.
 */
export const SettingsFileChannels = {
  /** Write the file and its schema from the DB, start watching, and answer the path. */
  OPEN: 'settings-file:open',
  /** Open the file in the system editor, when the embedded IDE cannot. */
  OPEN_EXTERNAL: 'settings-file:open-external',
  STATUS: 'settings-file:status',
  /** Push: the status changed (a save applied, refused, or a write skipped). */
  STATUS_CHANGED: 'settings-file:status-changed',
  /** Push: a save changed these settings keys, for the window to re-read. */
  APPLIED: 'settings-file:applied',
} as const

export const MachineChannels = {
  LIST: 'machines:list',
  CREATE: 'machines:create',
  UPDATE: 'machines:update',
  DELETE: 'machines:delete',
  REORDER: 'machines:reorder',
  /** Parse ~/.ssh/config into host candidates for the "Add machine" picker. */
  LIST_SSH_HOSTS: 'machines:list-ssh-hosts',
  /**
   * IAP tunnel targets discovered from ~/.ssh/config ProxyCommand lines, so a
   * paired phone can offer VMs instead of asking for project/zone/instance by
   * hand. Served by whichever backend holds the ssh config.
   */
  LIST_IAP_TARGETS: 'machines:list-iap-targets',
  /** Cached per-remote tree snapshots for offline read-only browse. */
  GET_SNAPSHOTS: 'machines:get-snapshots',
  /** Persist a freshly-scanned remote tree snapshot. */
  SAVE_SNAPSHOT: 'machines:save-snapshot',
  /** Open an ssh tunnel to a remote and boot its backend. */
  CONNECT: 'machines:connect',
  /** Tear down a remote's tunnel. */
  DISCONNECT: 'machines:disconnect',
  /** Main -> renderer: per-machine connection status changed, optionally with a human-readable reason. */
  STATUS: 'machines:status',
  /** Current status + tunnel URL for every machine, so a reloaded renderer can re-dial live connections. */
  GET_STATUSES: 'machines:get-statuses',
  /** Backend -> clients: this backend's host CPU stayed high (`MachineCpuHighEvent`, shared/machine-cpu-alert.ts). */
  CPU_HIGH: 'machines:cpu-high',
  /** Whether `hub_remote_children` is on in the desktop: Settings shows the launch reconnect switch then. */
  HUB_REMOTE_ENABLED: 'machines:hub-remote-enabled',
  /** Desktop-only (ipcMain, never a phone): the token a connected machine's
   *  backend wants in the auth frame. */
  BACKEND_TOKEN: 'machines:backend-token',
  /** (machineId) -> MachineRoute[]: the routes stored for a machine, for Settings. */
  LIST_ROUTES: 'machines:list-routes',
  /** () -> PeerRoutesDescription: this machine's install id, certificate
   *  fingerprint and LAN/Tailscale routes, so a paired laptop learns them.
   *  Open to any session: it names addresses, never a credential. */
  DESCRIBE_ROUTES: 'machines:describe-routes',
} as const

/**
 * Laptop pairing on this computer's own Settings (`labs.multi_device_routes`).
 * Admin only, like `mobile-pairing:*`: a paired device must not mint itself a
 * card or join this computer to another one.
 */
export const PeerPairingChannels = {
  /** ({ scopes, mutual }) -> LaptopPairingCard */
  CREATE_CARD: 'peer-pairing:create-card',
  /** (address) -> { url, fingerprint, fingerprintCheck }, before a typed code is sent */
  INSPECT: 'peer-pairing:inspect',
  /** (JoinLaptopInput) -> JoinLaptopResult */
  JOIN: 'peer-pairing:join',
  /** (machineId) -> { ok }: revoke here, tell the other laptop, forget it. */
  REMOVE: 'peer-pairing:remove',
  /** () -> PairingReadiness: can another laptop reach this one, and why not. */
  READINESS: 'peer-pairing:readiness',
  /** () -> PairingReadiness: the pairing screen's one button, turn on connections from other devices. */
  ENABLE_CONNECTIONS: 'peer-pairing:enable-connections',
  /** () -> OneWayPair[]: laptops that reach this one while this one cannot reach them. */
  ONE_WAY: 'peer-pairing:one-way',
  /** Event, no args: the one-way list may have changed (a paired laptop connected). */
  ONE_WAY_CHANGED: 'peer-pairing:one-way-changed',
  /** (installId) -> { ok }: ask that laptop to finish pairing; it confirms on its screen. */
  REQUEST_FINISH: 'peer-pairing:request-finish',
  /** (machineId, 'received' | 'declined') -> { ok }: log a paired laptop's finish request on this side. */
  NOTE_REQUEST: 'peer-pairing:note-request',
  /** (machineId) -> { ok }: confirm a finish request; hand that laptop a session here. */
  FINISH: 'peer-pairing:finish',
  /** () -> DiscoveredLaptop[] (Labs laptop_discovery): Switchboard desktops on the tailnet. */
  DISCOVER: 'peer-pairing:discover',
} as const

/** What one paired laptop calls on the other with its own session. */
export const PeerLinkChannels = {
  /** ({ token, description }) -> { ok }. Once, right after a mutual pairing. */
  PAIR_BACK: 'peer-link:pair-back',
  /** () -> { ok }: the caller removed this pairing; drop its session and machine here. */
  UNPAIR: 'peer-link:unpair',
  /** () -> PairRequestState: does this laptop ask the caller to finish pairing both ways? */
  PAIR_REQUEST: 'peer-link:pair-request',
  /** () -> { ok }: the caller's Cancel on a finish request; drops its pending pair-back. */
  PAIR_DECLINE: 'peer-link:pair-decline',
  /** Event ({ installId }): this laptop asked the paired laptop with that install id to finish pairing.
   *  Sent when asked and again each time that laptop connects while the ask is pending. */
  PAIR_REQUESTED: 'peer-link:pair-requested',
} as const

/**
 * Settings > Storage. Every call names an item of `STORAGE_ITEMS`, never a
 * path, and admin-only, since clearing a cache and removing a download are
 * machine maintenance rather than chat work.
 */
export const StorageChannels = {
  /** () -> StorageUsage. Measures every catalogued folder of the user data dir. */
  USAGE: 'storage:usage',
  /** (ClearableStorageId) -> StorageActionResult. Empties that session's caches only. */
  CLEAR_CACHE: 'storage:clear-cache',
  /** (RemovableStorageId) -> StorageActionResult. Deletes a download the feature fetches again. */
  REMOVE_FEATURE: 'storage:remove-feature',
} as const

/** The database card of the same page. Served by the desktop's own window only (`storage-reclaim/desktop.ts`). */
export const DatabaseStorageChannels = {
  /** () -> DatabaseStorageStatus. */
  STATUS: 'storage:database-status',
  /** () -> number | null. Roughly what a reclaim frees; reads the whole message table, in a process of its own. */
  FREEABLE: 'storage:database-freeable',
  /** () -> ReclaimActionResult. Restarts the app and rewrites the database before it opens. */
  RECLAIM: 'storage:database-reclaim',
  /** () -> ReclaimActionResult. Restarts the app on the backup, and keeps the current database. */
  RESTORE: 'storage:database-restore',
  /** () -> ReclaimActionResult. */
  DELETE_BACKUP: 'storage:database-delete-backup',
  /** () -> void. */
  DISMISS_RESULT: 'storage:database-dismiss-result',
} as const

/**
 * Settings > Archive & data > Worktrees. Rules in `shared/worktree-manager.ts`; the backend re-checks every
 * removal against fresh git state.
 */
export const WorktreeManagerChannels = {
  /** (projectPaths?: string[]) -> WorktreeInventory. Every project when omitted. */
  INVENTORY: 'worktree-manager:inventory',
  /** (path, { refresh? }) -> { bytes: number | null }. Cached; computed in a child process. */
  SIZE: 'worktree-manager:size',
  /** ({ projectPath, worktreePath, acknowledged }) -> { ok: true } | { ok: false, error }. */
  REMOVE: 'worktree-manager:remove',
  GET_PROTECTION: 'worktree-manager:get-protection',
  /** (WorktreeProtectionPatch) -> WorktreeProtection. */
  SET_PROTECTION: 'worktree-manager:set-protection',
} as const

export const FilesChannels = {
  /** Lean directory listing (name/isDir) - remote add-project path autocomplete. */
  LIST_DIR: 'files:list-dir',
  WRITE_FILE: 'files:write-file',
  DELETE_FILE: 'files:delete-file',
  RESOLVE: 'files:resolve',
  LIST_ALL: 'files:list-all',
  /** An .html file's text for the HTML preview of a remote chat, capped at PREVIEW_MAX_BYTES. */
  READ_HTML: 'files:read-html',
} as const

/** A file an agent linked in a chat, opened with the OS default app (desktop only, main/files/open-local-file.ts). */
export const LocalFileChannels = {
  OPEN: 'local-file:open',
  /** Where a file named in a chat is; several paths when the name fits several files. */
  FIND: 'local-file:find',
} as const

/**
 * HTML preview pane (desktop only, see main/preview/). OPEN loads a local file
 * or remote-read content into the preview session; EVENT pushes file changes
 * and blocked requests.
 */
export const PreviewChannels = {
  OPEN: 'preview:open',
  CLOSE: 'preview:close',
  SET_COLOR_SCHEME: 'preview:set-color-scheme',
  OPEN_EXTERNAL: 'preview:open-external',
  EVENT: 'preview:event',
} as const

/**
 * Inline live pages (```html-live, shared/html-live.ts). INLINE_OPEN,
 * INLINE_CLOSE and INLINE_CAPTURE are desktop-only (an inline frame's document in the preview
 * session). The rest run on the backend that holds the chat, under capability
 * `html_live_images_v1`: LOAD `(key)` answers `HtmlLiveState`, UPDATE
 * `(key, { image?, savedPath? })` stores the desktop's still image or the
 * Save as file path, OPEN_ON_DESKTOP `(HtmlLiveOpenRequest)` from a phone
 * pushes OPEN_REQUEST, which a desktop window answers by opening the pane.
 */
export const HtmlLiveChannels = {
  INLINE_OPEN: 'preview:inline-open',
  INLINE_CLOSE: 'preview:inline-close',
  /** `(webContentsId)` -> a still image (data URL) of an inline frame, or null. */
  INLINE_CAPTURE: 'preview:inline-capture',
  LOAD: 'html-live:load',
  UPDATE: 'html-live:update',
  OPEN_ON_DESKTOP: 'html-live:open-on-desktop',
  OPEN_REQUEST: 'html-live:open-request',
} as const

/**
 * The agent's `preview_visual` (desktop only, shared/visual-preview.ts):
 * main pushes REQUEST `(id, VisualPreviewRequest)` to its window, which draws
 * the block hidden and answers RESULT `(id, VisualPreviewResult)`. CANCEL
 * `(id)`: main stopped waiting, so the window drops it.
 */
export const VisualPreviewChannels = {
  REQUEST: 'visual-preview:request',
  RESULT: 'visual-preview:result',
  CANCEL: 'visual-preview:cancel',
} as const

/**
 * The Device panel (desktop only, `main/devices/ipc.ts`). Only the app's own
 * window may call these. STREAM pushes `(viewId, DeviceStreamMessage)`, CHANGED
 * (no payload) that STATE would answer something new. STOP_AGENTS `(deviceId)`
 * cuts every agent off that device at once.
 */
export const DeviceChannels = {
  STATE: 'devices:state',
  INSTALL_TOOLS: 'devices:install-tools',
  INSTALL_CANCEL: 'devices:install-cancel',
  ATTACH: 'devices:attach',
  DETACH: 'devices:detach',
  VIEW: 'devices:view',
  INPUT: 'devices:input',
  ROTATE: 'devices:rotate',
  SCREENSHOT: 'devices:screenshot',
  CAPTURE: 'devices:capture',
  SAVE_SCREENSHOT: 'devices:save-screenshot',
  QUALITY: 'devices:quality',
  MEMORY: 'devices:memory',
  START: 'devices:start',
  SHUT_DOWN: 'devices:shut-down',
  GRANTS: 'devices:grants',
  REVOKE: 'devices:revoke',
  STREAM: 'devices:stream',
  STOP_AGENTS: 'devices:stop-agents',
  WATCH: 'devices:watch',
  TAKE_OVER: 'devices:take-over',
  HAND_BACK: 'devices:hand-back',
  PAIR_QR: 'devices:pair-qr',
  PAIR_CODE: 'devices:pair-code',
  PAIR_CANCEL: 'devices:pair-cancel',
  CONNECT: 'devices:connect',
  CONNECT_KNOWN: 'devices:connect-known',
  PAIRING_ADDRESS: 'devices:pairing-address',
  FORGET: 'devices:forget',
  CHANGED: 'devices:changed',
} as const

/**
 * Per-thread branch picker. `LIST_REFS` returns local + remote branches
 * annotated with which one is `current` and the absolute path of the
 * worktree (if any) each branch is checked out in. `SWITCH_REF` runs
 * `git checkout` after server-side ref-name validation.
 */
export const GitChannels = {
  LIST_REFS: 'git:list-refs',
  SWITCH_REF: 'git:switch-ref',
  CURRENT_BRANCH: 'git:current-branch',
  /** Lines added and removed in the working tree against HEAD (the chat Details popover). */
  DIFF_STAT: 'git:diff-stat',
  /**
   * Push-based branch-chip updates: WATCH_HEAD starts a refcounted
   * fs-watcher on the repo's git dir; HEAD_CHANGED is emitted with the
   * watched cwd whenever HEAD moves (checkout - including ones made in a
   * terminal pane). UNWATCH_HEAD releases the reference.
   */
  WATCH_HEAD: 'git:watch-head',
  UNWATCH_HEAD: 'git:unwatch-head',
  HEAD_CHANGED: 'git:head-changed',
  /**
   * Create a deterministic-path worktree under userData/worktrees for a
   * new chat session and return its absolute path + the branch we
   * created. Caller stamps the result onto the session's `worktreePath`
   * so START_SESSION uses it as cwd.
   */
} as const

export const WorktreeCreationChannels = {
  CREATE: 'worktree-creation:create',
  GET: 'worktree-creation:get',
  ACT: 'worktree-creation:act',
  PROGRESS: 'worktree-creation:progress',
} as const

/**
 * Embedded IDE (code-server in a webview). ENSURE boots the per-app server
 * (first call pays the one-time binary download) and serves `folder`; STATUS
 * pushes lifecycle updates; OPEN routes open-at-line to the extension host
 * serving the folder; SELECTION carries cmd+l captures from the workbench;
 * STOP is the idle shutdown (hidden pane reclaims the server's RAM).
 */
/**
 * Mobile push. The backend sends, because the phone is asleep when it matters.
 * VIEWING tells the backend which thread a device has open, so it is not
 * notified about the screen already in the user's hand.
 */
/**
 * Reviews: pull request data read from GitHub (gh CLI) and Bitbucket Cloud
 * where the backend runs. Read-only. A paired phone may call these.
 */
export const PullRequestChannels = {
  LIST: 'pull-requests:list',
  DETAIL: 'pull-requests:detail',
  FILES: 'pull-requests:files',
  CONVERSATIONS: 'pull-requests:conversations',
  CHECKS: 'pull-requests:checks',
  /** Chat ↔ PR links (`shared/pull-request-links.ts`). Open to a paired phone like the reads: a link only points Reviews at a chat. */
  LINKS: 'pull-requests:links',
  LINKED_CHATS: 'pull-requests:linked-chats',
  LINKABLE_CHATS: 'pull-requests:linkable-chats',
  LINK: 'pull-requests:link',
  UNLINK: 'pull-requests:unlink',
  HISTORY_SCAN: 'pull-requests:history-scan',
  /** Event: `{ conversationId }`, the root id whose links changed. */
  LINKS_CHANGED: 'pull-requests:links-changed',
  /** `(ref)` -> `PrResult<PrReviewerCandidate[]>`: who the Reviewers card offers to add. */
  REVIEWER_CANDIDATES: 'pull-requests:reviewer-candidates',
  /** `(ref)` -> `{ ok }`. Local only (the backend's database), nothing reaches the host, so a phone may call them. */
  HIDE: 'pull-requests:hide',
  UNHIDE: 'pull-requests:unhide',
  /** `(repos: RepoRef[])` -> `{ ok }`. Local like HIDE; a hidden repository is not read at all (`shared/pull-request-hidden-repos.ts`). */
  HIDE_REPOS: 'pull-requests:hide-repos',
  UNHIDE_REPOS: 'pull-requests:unhide-repos',
} as const

/**
 * The human write actions on a pull request, one channel per action, each
 * `(ref, input)` -> `PrResult<PrWriteDone>` (`shared/pull-request-writes.ts`).
 * Admin-scoped in `shared/device-auth.ts`, except the ones a `pr-write` phone
 * may call (`PHONE_PR_WRITE_CHANNELS` in `shared/pull-request-phone-writes.ts`).
 */
export const PullRequestWriteChannels = {
  REPLY: 'pull-requests:reply',
  RESOLVE: 'pull-requests:resolve',
  UNRESOLVE: 'pull-requests:unresolve',
  COMMENT: 'pull-requests:comment',
  INLINE_COMMENT: 'pull-requests:inline-comment',
  SUBMIT_REVIEW: 'pull-requests:submit-review',
  MERGE: 'pull-requests:merge',
  RERUN_CHECK: 'pull-requests:rerun-check',
  ADD_REVIEWER: 'pull-requests:add-reviewer',
  REMOVE_REVIEWER: 'pull-requests:remove-reviewer',
  /** `(ref)`: Bitbucket decline, GitHub close. */
  DECLINE: 'pull-requests:decline',
} as const

/** Phone pull request writes (`shared/pull-request-phone-writes.ts`). `pr-write` or `admin`. */
export const PullRequestPhoneChannels = {
  /** `(ref)` -> `PrResult<{ account: string }>`: who a write on that pull request posts as. */
  WRITE_ACCOUNT: 'pull-requests:write-account',
} as const

/**
 * Source control accounts for Reviews. Admin-scoped as a prefix in
 * `shared/device-auth.ts`: a phone can neither read nor set them.
 */
export const SourceControlChannels = {
  STATUS: 'source-control:status',
  SET_BITBUCKET: 'source-control:set-bitbucket',
  REMOVE_BITBUCKET: 'source-control:remove-bitbucket',
  TEST: 'source-control:test',
} as const

export const PushChannels = {
  REGISTER: 'push:register',
  UNREGISTER: 'push:unregister',
  VIEWING: 'push:viewing',
} as const

export const IdeChannels = {
  ENSURE: 'ide:ensure',
  /** Write workbench.colorTheme into code-server's settings.json - applied live by its file watcher. */
  SET_THEME: 'ide:set-theme',
  STATUS: 'ide:status',
  OPEN: 'ide:open',
  SELECTION: 'ide:selection',
  /** Workbench terminal intercepted (ctrl+` / cmd+j) - renderer opens Switchboard's terminal pane. */
  TERMINAL_REQUEST: 'ide:terminal-request',
  DS_MODE_REQUEST: 'ide:ds-mode-request',
  STOP: 'ide:stop',
} as const

/**
 * Backend speech-to-text (whisper.cpp server). TRANSCRIBE accepts a base64
 * audio payload and returns the corrected transcript; STATUS pushes whisper
 * lifecycle updates (stopped | downloading | starting | ready | error).
 * Served by both hosts so a paired phone reaches it over WS/TCP too.
 */
export const SttChannels = {
  TRANSCRIBE: 'stt:transcribe',
  STATUS: 'stt:status',
} as const

export const BookmarkChannels = {
  SAVE: 'bookmark:save',
  REMOVE: 'bookmark:remove',
  LIST: 'bookmark:list',
} as const

export const ProviderInstanceChannels = {
  LIST: 'provider-instances:list',
  UPSERT: 'provider-instances:upsert',
  DELETE: 'provider-instances:delete',
  /** Probe the credentials with a no-op call (claude auth status, codex
   *  login status, opencode models). Returns `{ ok, message }`. */
  TEST: 'provider-instances:test',
  /** The same probe for an account not saved yet (the Add agent dialog):
   *  `(draft)` with agentType, authMode, env, oauthDir and configJson.
   *  Terminal-scoped (src/shared/device-auth.ts): it runs a command. */
  TEST_DRAFT: 'provider-instances:test-draft',
  /** Read this instance's subscription usage limits. Returns ProviderUsage;
   *  never throws, reports failures via its `status` field. */
  USAGE: 'provider-instances:usage',
  /** `(period: SpendPeriod) -> SpendRow[]`: stored per-turn tokens and cost, summed per agent and account. */
  SPEND: 'provider-instances:spend',
  /** `(month: '2026-12') -> MonthStats`: one month counted for Usage > Monthly recap. */
  MONTH: 'provider-instances:month',
  /** Spend one banked Codex rate-limit reset: `(id, creditId?)` returns
   *  CodexResetResult. Admin-scoped (src/shared/device-auth.ts). */
  CONSUME_RESET: 'provider-instances:consume-reset',
  CREATE_OAUTH_DIR: 'provider-instances:create-oauth-dir',
  /** `() -> ClaudeCliSource`: answered for desktops before `CLI_INFO`. */
  CLAUDE_CLI: 'provider-instances:claude-cli',
  /** `(kind: AgentProvider) -> AgentCliInfo`: the agent CLI this backend runs (Settings > Accounts, the picker). */
  CLI_INFO: 'provider-instances:cli-info',
  /** Local-only: resolve an instance's oauth_dir absolute path (not a secret,
   *  just a path). Used to forward the dir NAME to a remote at session start. */
  RESOLVE_OAUTH_DIR: 'provider-instances:resolve-oauth-dir',
} as const

export const ProviderChannels = {
  START_SESSION: 'provider:start-session',
  SEND_TURN: 'provider:send-turn',
  SUBMIT_USER_TURN: 'provider:submit-user-turn',
  RESOLVE_USER_TURN: 'provider:resolve-user-turn',
  INTERRUPT: 'provider:interrupt',
  RESPOND_TO_REQUEST: 'provider:respond-to-request',
  STOP_SESSION: 'provider:stop-session',
  SWITCH_INSTANCE: 'provider:switch-instance',
  /** Move the conversation's execution root. Backend-owned transaction. */
  RELOCATE_EXECUTION_ROOT: 'provider:relocate-execution-root',
  SET_RUNTIME_MODE: 'provider:set-runtime-mode',
  SET_MODEL: 'provider:set-model',
  SET_REASONING_EFFORT: 'provider:set-reasoning-effort',
  LIST_MODELS: 'provider:list-models',
  /** Live catalog of an instance without a chat; `threadId` only routes it to a machine. */
  LIST_CATALOG: 'provider:list-catalog',
  /**
   * Sessions running on this backend right now, whichever client started them.
   * A client that was not connected when a session started has no other way to
   * learn it exists: runtime events are broadcast but not replayed from before
   * the session began.
   */
  LIST_SESSIONS: 'provider:list-sessions',
  /**
   * A thread's still-open approval/question/plan cards, from the registry's
   * own bookkeeping rather than a live event. A resume gap or a reload drops
   * the event that opened one of these for good, so a client asks this after
   * such a gap, a reconnect, or opening a thread, and appends whatever it is
   * missing. Gated behind the `pending_requests_v1` backend capability.
   */
  GET_PENDING_REQUESTS: 'provider:get-pending-requests',
  /**
   * Messages the backend holds until the running turn ends (`QueuedTurnSummary[]`),
   * for a client that opens a thread or re-seeds after a resume gap. Promote
   * sends one into the running turn now; cancel takes it back. All three are
   * gated behind the `turn_queue_controls_v1` backend capability.
   */
  LIST_QUEUED_TURNS: 'provider:list-queued-turns',
  PROMOTE_QUEUED_TURN: 'provider:promote-queued-turn',
  CANCEL_QUEUED_TURN: 'provider:cancel-queued-turn',
  /** Start a queue held after a failed or usage-limited turn (`turn.queue-held`). */
  RESUME_QUEUED_TURNS: 'provider:resume-queued-turns',
  /** Auto-resume after a usage limit (`limit_auto_resume`): whether it is on, a chat's Limited row, Cancel, Resume now. */
  LIMIT_RESUME_ENABLED: 'provider:limit-resume-enabled',
  LIMIT_RESUME_GET: 'provider:limit-resume-get',
  LIMIT_RESUME_OUTLOOK: 'provider:limit-resume-outlook',
  /** A chat's idle compaction mode and prompt cache lifetime (`CompactionPolicy`, null for an agent with none). */
  COMPACTION_POLICY: 'provider:compaction-policy',
  LIMIT_RESUME_CANCEL: 'provider:limit-resume-cancel',
  LIMIT_RESUME_NOW: 'provider:limit-resume-resume-now',
  /** Child chats (`hub_children`): a chat's `HubChatView` (its parent, or its children). */
  HUB_LIST_CHILDREN: 'provider:hub-list-children',
  /** A chat's subagent tree (`SubagentTree`, shared/subagent-tree): hub children, start_chat chats, Claude tasks. Read-only. */
  SUBAGENT_TREE: 'provider:subagent-tree',
  /** Main -> clients: an open child's card has waited `HUB_CARD_ALERT_MS` (`{ child, parent, summary }`, chat refs). */
  HUB_CHILD_WAITING: 'provider:hub-child-waiting',
  /** Deliver: lift a parent's hold and send its pending child updates at its next idle. */
  HUB_DELIVER_HELD_WAKES: 'provider:hub-deliver-held-wakes',
  /** Stop all of a parent's open children (holding its updates), or one child: `(parentId, childId?)`. */
  HUB_STOP_CHILDREN: 'provider:hub-stop-children',
  /** `(threadId)`: cuts agents off every device this chat uses. Only takes power away, so a phone may call it. */
  STOP_DEVICE_ACCESS: 'provider:stop-device-access',
  /** `(threadId)` → the newest `DeviceShot` an agent took in this chat, or null. In memory only. */
  LATEST_DEVICE_SHOT: 'provider:latest-device-shot',
  /** Resume one stopped open child: Switchboard's own turn, since a child hears no user message. */
  HUB_RESUME_CHILD: 'provider:hub-resume-child',
  /** Settle one child from its row: `(parentId, childId)` → `{ ok, message }`. The same rules as `settle_children`. */
  HUB_SETTLE_CHILD: 'provider:hub-settle-child',
  LIST_SKILLS: 'provider:list-skills',
  /** `(threadId, name)` → the body of a skill the chat's agent lists, read from a known skill folder only. */
  READ_SKILL: 'provider:read-skill',
  ANSWER_QUESTION: 'provider:answer-question',
  /**
   * Hand a message from one live session to another on the same backend.
   * User-directed only (the `/send-to` composer command); no agent-callable
   * tool reaches this. Payload is a `PeerMessageInput`.
   */
  DELIVER_PEER_MESSAGE: 'provider:deliver-peer-message',
  /**
   * Session links (`shared/peer-links.ts`). User-directed only, like
   * DELIVER_PEER_MESSAGE: no agent tool reaches these. LINK takes
   * `{ threadId, peerThreadId, messages? }`, UNLINK `{ threadId, peerThreadId? }`
   * (no peer = unlink all), LIST `{ threadId }`; each answers `PeerLinkView[]`.
   * LINK and EXTEND are admin-scoped (`device-auth.ts`): a phone may unlink only.
   */
  LINK_PEER: 'provider:link-peer',
  /** `{ threadId, peerThreadId }`: Extend, more messages and a fresh window. */
  EXTEND_PEER_LINK: 'provider:extend-peer-link',
  UNLINK_PEER: 'provider:unlink-peer',
  LIST_PEER_LINKS: 'provider:list-peer-links',
  /** Broadcast `{ threadIds }` (root ids) whose links or link budgets changed. */
  PEER_LINKS_CHANGED: 'provider:peer-links-changed',
  /**
   * Merge-back (`shared/merge-back.ts`): a fork sends a summary of its work
   * back to its parent chat, which carries it to its agent with the user's
   * next message. PREVIEW `(forkThreadId)` answers `MergeBackPreview`; SEND
   * `(forkThreadId, text, token)`, EDIT `(parentThreadId, id, text)` and
   * DISCARD `(parentThreadId, id)` answer `MergeBackActionResult`. Open to a
   * phone (a user action in the user's own chats). Gated behind the
   * `fork_merge_back_v1` backend capability.
   */
  MERGE_BACK_PREVIEW: 'provider:merge-back-preview',
  MERGE_BACK_SEND: 'provider:merge-back-send',
  MERGE_BACK_EDIT: 'provider:merge-back-edit',
  MERGE_BACK_DISCARD: 'provider:merge-back-discard',
  EVENT: 'provider:event',
  IS_AVAILABLE: 'provider:is-available',
  /** Proactive remote-auth preflight - args[0] is a threadId purely so the
   *  preload RoutingTable routes the call to the session's machine. */
  CHECK_REMOTE_AUTH: 'provider:check-remote-auth',
} as const

/**
 * Anonymous usage counts (main/analytics.ts). The renderer may only report
 * the event names in `RENDERER_ANALYTICS_EVENTS`; everything else is
 * tracked by the main process itself.
 */
export const AnalyticsChannels = {
  TRACK: 'analytics:track',
} as const

/**
 * Open a project on another machine (`shared/project-clone.ts`). SOURCE and
 * READ_IGNORED run on the backend that holds the project; CLONE, STATUS and
 * WRITE_IGNORED on the target. All need the `terminal` scope.
 */
export const ProjectCloneChannels = {
  SOURCE: 'project-clone:source',
  READ_IGNORED: 'project-clone:read-ignored',
  CLONE: 'project-clone:clone',
  STATUS: 'project-clone:status',
  WRITE_IGNORED: 'project-clone:write-ignored',
} as const

/**
 * The desktop's answer to an agent's secret request (`request_secret`) and the
 * saved line's Extend and Delete now. Request and response only, never an
 * event, and `admin` scope in device-auth, so no phone can call them. The
 * answer carries the value: nothing may log or trace its arguments.
 */
export const AgentSecretChannels = {
  /** (threadId, cardId, { save: string } | { decline: true }) */
  ANSWER: 'agent-secret:answer',
  /** (threadId, secretId) → { ok, expiresAt } */
  EXTEND: 'agent-secret:extend',
  /** (threadId, secretId) */
  DELETE: 'agent-secret:delete',
  /** (threadId) → the chat's saved secrets: id, name, card id and times, never a value */
  LIST: 'agent-secret:list',
} as const

/**
 * The owner's Instinct bridge setup on the desktop (Settings > Labs, flag
 * `instinct_bridge`). `admin` scope in device-auth: a phone can neither read
 * the local paths nor change which projects the bridge may open.
 */
export const BridgeChannels = {
  /** () → { enabled, projects: BridgeProjectSetupRow[] } */
  LIST_PROJECTS: 'bridge:list-projects',
  /** ({ path, allowed }) → the same as LIST_PROJECTS */
  SET_PROJECT_ALLOWED: 'bridge:set-project-allowed',
  /** ({ projectId, mode }) → the same as LIST_PROJECTS; the widest mode the bridge may drive a chat there in */
  SET_PROJECT_MODE: 'bridge:set-project-mode',
  /** (projectId) → the same as LIST_PROJECTS; works when the folder is gone */
  REMOVE_PROJECT: 'bridge:remove-project',
  /** () → BridgeDeviceStatus: this desktop's enrollment and relay connection */
  DEVICE_STATUS: 'bridge:device-status',
  /** ({ label }) → BridgeDeviceStatus; makes the device key once, refused while the flag is off */
  ENROLL_DEVICE: 'bridge:enroll-device',
  /** ({ label }) → BridgeDeviceStatus */
  SET_DEVICE_LABEL: 'bridge:set-device-label',
  /** () → BridgeDeviceStatus; deletes the local device key */
  REMOVE_DEVICE: 'bridge:remove-device',
  /** () → BridgeChecksSetup: the named checks per allowed project and their newest recorded run */
  LIST_CHECKS: 'bridge:list-checks',
  /** ({ projectId, checks }) → the same as LIST_CHECKS; a check is a program and an argument array */
  SET_CHECKS: 'bridge:set-checks',
  /** () → BridgeStopStatus; works with the flag off */
  STOP_STATUS: 'bridge:stop-status',
  /** () → BridgeStopStatus; stops all bridge work on this desktop and kills new work */
  STOP_ALL: 'bridge:stop-all',
  /** () → BridgeStopStatus; clears a kill, only on a desktop that is not enrolled */
  CLEAR_KILL: 'bridge:clear-kill',
} as const

/**
 * Whether a channel's arguments may hold a secret value. Nothing logs, times,
 * traces or queues such a call's arguments (`perf-handler`, `ws-transport`).
 */
export function carriesSecretArgs(channel: string): boolean {
  return channel.startsWith('agent-secret:')
}

/**
 * What one desktop's hub client calls on another machine's backend. Only a session holding `hub` or `admin` reaches these, and a
 * `hub`-only session reaches nothing else (`isChannelAllowed`). Events with
 * these names are the only ones a `hub`-only session receives.
 */
export const HubRemoteChannels = {
  /** () → HubMachineDescription (shared/hub-remote.ts). Answers with the flag off too. */
  DESCRIBE: 'hub-remote:describe',
  /** (HubRemoteStartRequest) → HubRemoteStartAnswer (shared/hub-remote.ts). Refused with the flag off. */
  START_CHILD: 'hub-remote:start-child',
  /** (HubOutboxPullRequest) → { v: 1, items: HubOutboxItem[] }: unacked items for that desktop. Answers with the flag off too. */
  OUTBOX_PULL: 'hub-remote:outbox-pull',
  /** (HubOutboxAckRequest) → { v: 1, acked: number }: marks that desktop's items acked. Idempotent. */
  OUTBOX_ACK: 'hub-remote:outbox-ack',
  /** Event, no payload: a child here wrote an outbox item for a parent on another machine. */
  OUTBOX: 'hub-remote:outbox',
  /** Event (parentIds: string[]): children of these parent stubs changed here; coalesced. Hub and admin sockets only. */
  CHILDREN_CHANGED: 'hub-remote:children-changed',
  /** (HubRemoteViewRequest) → HubRemoteViewAnswer: the child states of that desktop's parent stub. */
  VIEW: 'hub-remote:view',
  /** (HubRemoteReadRequest) → HubRemoteToolAnswer: what `read_child` answers here. */
  READ_CHILD: 'hub-remote:read-child',
  /** (HubRemoteDeliverRequest) → HubRemoteActAnswer: the parent's message, through `peerDelivery` here. */
  DELIVER: 'hub-remote:deliver',
  /** (HubRemoteChildRequest) → HubRemoteInterruptAnswer: `interrupt_child` here. */
  INTERRUPT: 'hub-remote:interrupt',
  /** (HubRemoteStopRequest) → HubRemoteStopAnswer: stops the child, or settles it with `settle`. */
  STOP: 'hub-remote:stop',
  /** (HubRemoteMoveRequest) → HubRemoteToolAnswer: `move_child` to an account here. */
  MOVE: 'hub-remote:move',
  /** (HubRemoteStopAllRequest) → HubRemoteStopAllAnswer: stops every child of the stub. Idempotent. */
  STOP_ALL: 'hub-remote:stop-all',
} as const

/**
 * Browser-facing Web Access configuration, broker enrollment, Tailscale HTTPS
 * setup, and per-machine browser key approvals. All channels are `admin` scope
 * only (`SCOPE_REQUIRED_PREFIXES.admin` includes `web-access:`).
 */
export const WebAccessChannels = {
  STATUS: 'web-access:status',
  APPLY: 'web-access:apply',
  SET_ENABLED: 'web-access:set-enabled',
  SET_REQUIRE_APPROVAL: 'web-access:set-require-approval',
  SET_BROKER_ORIGIN: 'web-access:set-broker-origin',
  ENROLL_START: 'web-access:enroll-start',
  UNLINK: 'web-access:unlink',
  TAILSCALE_STATUS: 'web-access:tailscale-status',
  TAILSCALE_SERVE: 'web-access:tailscale-serve',
  PENDING_APPROVALS: 'web-access:pending-approvals',
  APPROVE_BROWSER: 'web-access:approve-browser',
  DENY_BROWSER: 'web-access:deny-browser',
  /** backend -> renderer push: pending browser approval list changed. */
  PENDING_CHANGED: 'web-access:pending-changed',
} as const
