# Mobile app (Expo)

Detail for this part of the code. The root `AGENTS.md` holds the rules that apply everywhere (shipping checklist, cross-surface policy, logging, writing style); they apply here too.

## Mobile app (`apps/mobile/`)

Expo SDK 57 React Native client for the same backends. Talks to a desktop app
or a headless server through `WsTransport`, or to an IAP-tunnelled VM through
`IapTransport` (NDJSON over the raw TCP stream IAP gives us - `TcpHost` serves
that side). Imports `@shared/*` and nothing else from the repo.

**Update lanes.** Android ships the native app in `apps/android` through
Google Play (`mobile-release.yml`, see `docs/releasing.md`); this Expo app is
the iOS client. `mobile-ota.yml` publishes JS-only changes over expo-updates
with `--platform ios`. There is no in-app binary updater: `UpdateBanner` shows only the OTA restart, and native updates come from the App Store. Native changes - a new module, a permission, an SDK
bump - need a new iOS build. `runtimeVersion` uses the **`fingerprint`**
policy (changed 2026-08-01, was `appVersion`), so the hash covers native deps,
config plugins and the native-affecting parts of app.json. An OTA can therefore
only reach a binary whose native side matches it, with nobody having to
remember anything. `appVersion` pinned to the version *string*, so adding a
native module without bumping `version` shipped a bundle to an APK that lacked
it. `.fingerprintignore` keeps generated (`/android`, `/ios`) and test-only
paths out of the hash. Switching policy re-targets every future update, so
APKs built before the switch need replacing once. **`expo.version` is in that
hash too** (expo-updates asks for no `ExpoConfigVersions` source skip), so
raising the marketing version is a native-level change: every later OTA goes
to a runtime no installed binary has, and the OTA lane is dead until the new
build ships. Raise it only together with a new iOS build, and publish main's
OTA again for that build's runtime. Apple forces the bump as soon as a version
is on sale, because it closes that version's pre-release train
(`docs/releasing.md`, iOS App Store build).

**Historical: Expo Android release builds.** This app no longer ships on
Android, so the notes on verifying an Expo Android release build (cleartext
traffic, `expo prebuild -p android`) no longer apply. Android release
maintainers: follow "Native Android mobile release" in `docs/releasing.md`.
`plugins/withAndroidCleartextTraffic.js` and the iOS `NSAllowsArbitraryLoads`
plus `NSLocalNetworkUsageDescription` keys in app.json remain; iOS needs the
latter for direct LAN connections. Cleartext remains available only where the transport gate permits it.

**Transport security** (`lib/transport-gate.ts`, rules in `src/main/backend/AGENTS.md`): App Store and TestFlight builds (read from the binary with `getIosApplicationReleaseTypeAsync`, never from the bundle, because store and internal builds share the `production` OTA channel) refuse plain `ws://` to a remote host before dialing; an unreadable build type fails closed. The local Expo module `modules/pinned-websocket` autolinks on Apple and uses one ephemeral URLSessionWebSocketTask per socket. A QR `fp` selects `wss://` on the same port, accepts only the leaf certificate's DER SHA-256, and never falls back to system trust or cleartext. A mismatch stops retries and asks to scan the QR again, with the same copy as Android. `lib/pinned-websocket.ts` adapts text and lifecycle events through WsTransport's optional socket factory. It removes listeners on close and filters late events by socket id. The native task matches WsHost's 64 MiB frame limit so image-bearing history can exceed URLSession's 1 MiB default. IAP is unchanged.

**Transport states on the Machines list** (`components/MachineRow.tsx`, `components/OldQrSheet.tsx`, rules and copy in `src/shared/connection-security.ts`): each row's state comes from `connectionSecurity` (IAP, certificate changed, refused, pinned, local, plain, in that order). Refused is `transportRefusal` returning a string, certificate changed is the row detail equal to `CERTIFICATE_CHANGED_MESSAGE`, pinned needs `canPinCertificates`. Refused, certificate-changed and error rows go under "Needs attention". Their Scan buttons open `Pair` with `{ editId, rescan: true }`, which scans into the saved machine and keeps its name. `PairScreen` opens `OldQrSheet` instead of saving an address the build refuses. Native Android copies the strings (`ConnectionSecurity.kt`), checked against `tests/fixtures/connection-security-copy.json`; change the copy in the shared file, regenerate the fixture with `SB_UPDATE_FIXTURES=1`, then update the Kotlin copy. On Android the Machines screen and the Home machine list draw the same `ConnectionRow`, `RefusedHint` and `CertificateChangedSheet` (`ui/connections/ConnectionsScreen.kt`), and both present rows with `requireEncryption = !BuildConfig.DEBUG`; do not give Home its own row. JS only.

**Home recents** (`components/HomeRecents.tsx` above the machine list on `ConnectionsScreen`, rules in `lib/home-recents.ts`, data in `stores/recents.ts`): Android's `HomePresenter` ranking, five rows per page, a tap opens the chat. A row's status comes only from this run and only while its machine is connected: live chat-store statuses stamped with `statusAt` (a clock, `statusMark()`, stripped on rehydrate) and the `provider:list-sessions` reply taken on each Home visit, connect or resume gap; a live change after the request's mark beats the reply, a stale reply is dropped, and `setStatus` drops the reply when the machine leaves connected. The feed gives Approval or Input only for a chat live this run; Plan is not shown yet. Each machine's chat list persists (newest 50, `withoutDemo`) until `removeConnection` forgets it; statuses never persist. JS only.

**Native pinning rollout.** This needs a new App Store/TestFlight binary. `runtimeVersion.policy: fingerprint` includes `modules/pinned-websocket/ios` via Expo autolinking, so old binaries do not receive this native-changing OTA. `requireOptionalNativeModule` still returns null safely in Expo Go or an older binary: those runtimes keep the previous gate and original URL scheme, including refusing remote ws:// in store builds. Pairing URLs and SecureStore credentials are unchanged; no migration or identity/signing change. Local prebuild succeeds and the socket Swift compiles for arm64 iPhoneOS without signing; a full native app/bridge build still needs CocoaPods and device verification. Native callback tests run without a simulator: from `modules/pinned-websocket`, compile `swiftc ios/PinnedSocket.swift tests/main.swift -o /tmp/sb-pin-test` and run that executable. They cover challenge routing, not a TLS handshake.

**Push** (`src/main/push/`, `src/shared/push-policy.ts`): the BACKEND sends,
because the phone is asleep when it matters. `attachPushNotifier` subscribes to
the provider registry's bus and posts to Expo for approvals, questions, turn
end and errors only. Devices report which thread they have open so they are not
notified about the screen in the user's hand, and registration carries the
client's connection id, echoed back so a tap knows which backend to open.
Historical: while this Expo app also shipped on Android, its push needed FCM
credentials on the EAS project (Android > FCM V1). That lane is retired, and this app's `android.package` and `google-services.json` belong to it. Native Android still swaps its FCM token for an Expo token at exp.host, under package `app.tn07.switchboard` (the iOS bundle id; `app.switchboard.mobile` until 2026-10-21), so EAS needs an FCM V1 key assigned to that id. Its Firebase config is `apps/android/app/google-services.json`. A new registry is created when a closed window is reopened, so
the notifier must be re-attached there.

**Unpair push cleanup:** `connections.removeConnection` removes the saved config,
then awaits `push.unregisterWith` before closing the captured client. It uses the
existing `push:unregister` RPC once, waits at most two seconds, and forgets its
registration even offline. Demo connections never register or unregister.
Registration and pairing callbacks must not change state or save credentials
for a removed or replaced client. Credential writes are serialized per connection,
so unpair deletes keys after any session or legacy-token save already in flight.
Android also waits for unregister completion or the same two-second limit before
removing its fleet connection. Repeated Android removals share the same pending
unregister result, including its timeout.

**Saved projects, Settings, local Done notice** (Android's `BrowseModels.kt`, `SettingsScreen.kt`, `SwitchboardDeepLinkContract.kt`, `BackgroundTurnNotificationCoordinator.kt`): `stores/saved-projects.ts` keeps each machine's last project list (demo filtered, forgotten on unpair) and `ProjectsScreen` shows it with `savedProjectsStatus` until the machine answers. `SettingsScreen` opens from the Machines footer, the empty Machines screen and `switchboard://settings` (`lib/deep-link.ts` accepts only that path; the app.json scheme is `switchboard`). `lib/completion-notice.ts` posts a local "Done" for a background `turn.completed` only when the backend push does not cover it (push counts only a registration the backend confirmed; `ThreadScreen` releases its viewing lease through `onAppBackground`): iOS cannot replace a local notice with the remote one by id, as Android does. JS only, OTA lane.

**Reviews tab** (`ConnectionTabBar` under `ProjectsScreen` and `ReviewsScreen`, switched with `navigation.replace`, no tab library): the list lives in `stores/reviews.ts` per connection, filters in `prefs.prFilters`, a pending review pill in `prefs.threads[key].reviewPill` until the next send (`QueuedMessage.reviewPill`, `queuedTurnBody`). `PullRequestScreen` + `WorkOnPrSheet` are read-only except for phone writes; a "Work on PR" chat goes through `NewSessionScreen` with `pullRequest` (no first-message launch prompt: `lib/pr-chat.ts` links the PR and sends the first turn with the pill once the chat exists). JS only, so it ships on the OTA lane. Rules: `src/main/pull-requests/AGENTS.md`.

**Pull request writes** (`components/PrConversations.tsx`, `components/PrWriteSheet.tsx`, rules in `lib/pr-write.ts`, contract in `@shared/pull-request-phone-writes`): with `pr_write_scope_v1` the PR screen lists its threads; with the `pr-write` scope (`device-session:scopes`, read on every focus) it offers Reply and Resolve per open thread and Comment and Review on the pull request. The sheet trims the text once and sends that exact string with `phone: { shown, writeId }`; every Post asks for Face ID or the passcode (`lib/device-unlock.ts`, `expo-local-authentication`, a native module: needs a new iOS build) and mints a new write id. A send that throws is never re-sent: 'not permitted' shows the removed copy and hides the buttons, anything else shows "Not sure it posted" with Check thread. Drafts live in screen state only.

**File attachments** (`components/FileAttachments.tsx`, `hooks/useComposerFiles.ts`, rules in `lib/file-attachments.ts`, contract in `@shared/attachments`, desktop rules in `docs/feature-parity/phone-file-attachments.json`): the attach button opens a Photos or Files sheet; the picker opens from the sheet's `onDismiss`, because iOS does not present over a closing modal. Files uses `expo-document-picker`. `routePickedFile` sends PNG, JPEG, WebP, GIF and HEIC through the image path (a GIF over `MAX_IMAGE_LONG_SIDE` is refused, its size read with `Image.getSize`) and uploads any other file with `app:upload-attachment` when the backend has `attachment_upload_v1` and the file is within `MAX_UPLOAD_ATTACHMENT_BYTES`. Each upload is a chip (`ComposerChip`, the review pill's look); send waits while one runs. Refusals show one line per file above the input. A text change that grows by more than `LARGE_PASTE_BYTES` (UTF-8) is taken out and uploaded as `pasted-text-N.txt` (`largePaste`); a failed upload puts it back. The turn carries the files in `QueuedMessage.attachments`, and `queuedTurnBody` builds review pill, text, then `attachmentTurn`. expo-document-picker is a native module: this needs a new iOS build, and the fingerprint keeps the OTA off older binaries.

**Agent marks** (`components/AgentMark.tsx`, data in `@shared/agent-marks`, desktop rules in `docs/feature-parity/provider-logos.json`): a conversation row draws the agent's own mark where the shared table has one, and keeps its text chip where it does not (Cursor, a local command, an agent this build does not know). `react-native-svg` is a native module, so this needs a new iOS build, not the OTA lane; the fingerprint keeps the OTA off older binaries. Android draws the same path data as vector drawables generated by `tests/unit/android-agent-mark-drawables.test.ts`.

**Share image on chat visuals** (`components/ChatVisual.tsx` captures the drawn WebView with `react-native-view-shot`; `components/HtmlLiveCard.tsx` writes the stored still image to the cache dir): both share through `expo-sharing`. These two are native modules, so this needs a new iOS build, not the OTA lane.

**Message search** (`screens/MessageSearchScreen.tsx`, rules in `lib/message-search.ts`, ported from Android's `MessageSearchCoordinator.kt` and `MessageSearchPresentation.kt`): the search button on the Projects and chat list headers opens Search chats over `app:search-messages` (two characters minimum, 200 ms debounce, 40 rows). A tap opens the chat at its newest messages; there is no in-chat find on either phone. JS only, OTA lane.

**Details sheet** (`components/ChatDetailsSheet.tsx`, rows in `lib/chat-details.ts`, Android `ChatDetails.kt`, desktop rules in `docs/feature-parity/chat-details-popover.json`): the header's info button shows only when the backend advertises `details_sheet_v1`. Each open reads `git:current-branch` and `git:diff-stat` for the chat's worktree (else project) and `provider-instances:usage` for its account, and refreshes the Reviews store with reason `focus` for the linked PR's checks. JS only, OTA lane.

**Chat list groups** (`ConversationsScreen`, rule in `lib/chat-activity.ts`, desktop and Android rules in `docs/feature-parity/sidebar-needs-you.json`): Needs you (an open approval, question or plan, or an error), Working (`running`) and Done recently, flat while nothing needs you or works and while searching. Open cards live in the chat store's `pending` map beside `threads` (so a chat nobody opened gets no feed entry), kept by `applyPendingRequestEvent` for every chat's live events, cleared by `invalidateConnection` and never cached; `stores/list-pending.ts` seeds the newest 15 chats on each list load (`pending_requests_v1`) and asks again when a live event raced the reply (`revision`). `threadActivity` and the pure `chatActivity` serve any other list that wants the same dot or group. JS only.

**Child chats** (`components/HubChildrenRow.tsx`, rules in `@shared/hub` and `lib/hub-children.ts`, Android `domain/thread/HubChildren.kt`, flags `hub_children` and `hub_remote_children`): only with `hub_children_v1` in the `ready` frame (advertised while the flag is on), a parent chat shows a Hub row ("Hub · 3 children" and the parent state) that opens its children: title, `childStateLabel` with the newest update, Open and Stop (`canStopHubChild`, `provider:interrupt` to `hubChildStopTarget`), and Stop all (`provider:hub-stop-children`). It reads `provider:hub-list-children` on open, after a resume gap and on each `hub.children-changed` for this chat. The chat list leaves out an open child whose parent it lists (`topLevelChatRows`) while the search box is empty; a search finds it. A child on another machine opens as its newest report and "Read on the desktop.", never as a chat; only with `hub_remote_children_v1` it shows its machine (`shownHubChild` hides it for display, Stop and Open keep `remote`). A state this build does not know reads "Unknown state" and is counted. JS only, OTA lane.

**Demo mode** (`@shared/phone-demo`, `lib/demo.ts`, `components/DemoStrip.tsx`): "Try the demo" on the empty Connections screen starts a runtime-only connection (`DEMO_CONNECTION_ID`, never in `configs`) whose `DemoTransport` answers from `src/shared/phone-demo/fixture/phone-demo.json` and plays its scripts on timers; it holds no socket. Native Android packs the same file as an asset (`build.gradle.kts`) and plays it with `PhoneDemoRpc.kt` (a `RemoteRpc`) inside `PhoneDemoRuntime.kt`, an in-memory runtime that replaces the real one while the demo is open and never touches Room, the outbox or the connection list; change the fixture's conventions in both players. Every screen under a connection is wrapped in `withDemoStrip` (strip + Leave demo; `NewSession` and `MessageSearch` show "not in the demo"). Nothing from the demo is stored: the chat cache and prefs `partialize` with `withoutDemo`, `saveQueued` skips it, a fork refuses before writing its intent, and `leaveDemo` drops the demo's state from every store. A new per-connection persisted store must filter it too. The push prompt waits for a paired machine (`initPushWhenPaired`), and voice says "Not in the demo" (`useDictation`'s `unavailableNote`). JS only, OTA lane.

**Testing: two runners, one rule.** Pure logic goes in the root vitest suite
(`tests/unit/**`, `@shared` alias resolves). Anything importing react-native
CANNOT load there, so components get jest instead: `npm test --prefix apps/mobile`,
config in `apps/mobile/jest.config.js`, tests in
`src/**/__tests__/**/*.test.{ts,tsx}`. The globs do not overlap (vitest matches
`.ts` under `tests/unit/` only), so neither runner sees the other's files. **A
root `npm install` is required as well as the mobile one** - the tests reach
`@shared/*` outside the package, so babel resolves its runtime helpers from the
root `node_modules`. CI runs the jest suite on the ubuntu runner only.

Keep decision logic in `src/lib/*.ts` (vitest) and assert only what RENDERS in
jest - `lib/composer.ts` and `lib/gestures.ts` hold the rules, and the component
test checks the glyph and label those rules produce. PanResponder derives
gesture state from real touch history, so a drag cannot be faked by calling the
handlers. Note that a plain `Pressable` tap is NOT a gesture and can be driven
with `root.findByProps({...}).props.onPress()` inside `act`; check the component tests before assuming a handler has coverage.

Three traps in that jest setup, all cost time:
- `@testing-library/react-native` 14 returned an EMPTY render result under this
  React 19 / RN 0.86 / jest-expo combination, even for a bare `<View>`, so
  `src/test/render.tsx` drives `react-test-renderer` directly. RNTL is NOT a
  dependency, so that finding cannot be re-verified from the repo; re-test it
  before assuming it still holds. `react-test-renderer` is itself deprecated by
  React, so this foundation has a shelf life.
- `findAll` visits composite instances as well as host ones. Without
  `{ deep: false }` every icon is found twice (the mock's testID rides on both),
  and a name comparison against `node.type` matches the composite. Host-node
  counts must test `typeof node.type === 'string'`.
- A decorative `Animated.loop` keeps firing on real timers after its test ends
  and crashes the worker inside react-native's `Easing` once jest tears the
  module registry down. `src/test/render.tsx` unmounts after every test.

**Looking at it.** `DevGalleryScreen` (dev-only route, linked from the bottom of
Connections) renders assistant text, tool calls and composer states on one
screen, for states that are awkward to reach on purpose. It is NOT every feed
row: `user`, `approval`, `question`, `plan`, `fileEdit`, `denial`, `error` and
`notice` are absent, and `approval`/`question` are the two most stateful.
Adding them means lifting their handlers out of `ThreadScreen` first (the
row components themselves live in `src/screens/ThreadFeedItems.tsx`, the
screen's styles in `thread-screen.styles.ts`). Its
loading and empty tiles are replicas against the gallery's own stylesheet, not
the production path, so they would not have caught the upside-down loader
(a `scaleY: -1` on `ThreadScreen`'s `emptyWrap` under the inverted `FlatList`).
`BuildStamp` shows version + channel + OTA id, and names an emergency launch
separately, because an APK plus stacked OTAs means the version alone does not
identify what is running.

**Trap that cost a whole debugging cycle:** if `expo-doctor` reports dependency
drift, fix it before believing anything else. A react-native/metro version
mismatch made Metro unable to resolve files outside the project root, which is
how this app reaches `src/shared`, and it surfaced only as a failed
"Bundle JavaScript" phase on EAS. `npx expo install --fix`, and keep doctor at
20/20.

**Patch drift crashes the iOS app on launch.** The store build links
precompiled Expo frameworks, each built against the expo-modules-core of its
own SDK patch release. iOS builds 3 to 5 (0.4.1) paired expo-image-manipulator
57.0.20 with expo-modules-core 57.0.8: the framework imported eight
`BaseModule`/`AnyModule` symbols the core did not export, so dyld killed the app
before any JS ran, and App Review rejected it under 2.1. EAS printed the drift
as a doctor warning and built anyway. `src/__tests__/expo-native-versions.test.ts`
now fails when a locked package is outside the range the installed `expo`
expects, and expo-modules-core is reached through `expo`, never as a direct
dependency. To check an IPA: `xcrun dyld_info -imports` on each framework under
`Payload/Switchboard.app/Frameworks`, and confirm `nm -gU` on the named library
exports every symbol.

**Inbox actions:** `components/HomeRecents.tsx`, `components/SnoozeSheet.tsx` and `stores/recents.ts` implement Snooze, Woke, Wake now, Settle and eight-second Undo. `chat_snooze` is on by default; the backend capabilities `chat_snooze_v1`, `chat_snooze_presets_v1` and `chat_settle_v1` gate the corresponding controls. Phones read saved presets but edit them on the desktop.

**Live pages:** `HtmlLiveCard`, `HtmlLiveFrame` and `lib/live-pages.ts` run at most one page under the shared `html-live-phone.ts` rules when the local `phone_html_live_run` preference is enabled. The default stays off pending device probes. Unknown RAM on iOS requires Run; backgrounding, scrolling or a lost renderer releases the running slot, and repeated crashes keep the still image. The iOS bundled libraries are copied by `scripts/build-visual-host.mjs`; Android loads `resources/sb-live` directly. Do not hand-edit the generated HTML or `.sblib` files.

**Selecting words in a message** (`components/MessageText.tsx`, `lib/text-menu.ts`, `modules/text-menu`): text of a message is a `MessageText`, which is `@bsky.app/react-native-uitextview` (a real UITextView) inside a `TextMenuContext` and a plain `Text` elsewhere. Text nested in it must be a `MessageText` too, because the native view does not draw React Native's `Text`. The local module adds Quote and Whole message to the text menu by adding the delegate's menu method to the library's `RNUITextView` class, before any view exists; check that class name and that the library still has no `editMenuForTextInRange` of its own when you raise its version. The text claims the touch, so the row does not also open its sheet. Native, so it needs a new iOS build.
