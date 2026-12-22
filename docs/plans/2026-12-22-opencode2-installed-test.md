# OpenCode 2 server: installed-build test

The test for slices 3 and 4 of [the plan](2026-12-22-opencode2-server.md). It needs the owner's OK before step 2, since step 2 copies his chats. An agent runs it. The owner's Switchboard stays open and is not touched.

## Why it cannot act as the real app

| Risk | What stops it | Read in |
|---|---|---|
| Two apps on one profile | `SB_USER_DATA` is set before the single-instance lock, so the test app has its own profile and lock | `main/index.ts` |
| Takes focus or covers the screen | `SB_E2E_BACKGROUND=1`: no Dock icon, transparent, click-through, never focused | `e2e/AGENTS.md` |
| Limit resumes, hub children, wakes and outbox, held and queued messages, approval cards, unfinished worktrees, forks and moves, bridge calls, pull request scans | `scripts/prepare-installed-test.sh` empties every table that is not on its keep list, so a new table starts empty too | the script |
| Snoozed chats waking | the snooze columns are cleared | `main/conversations/chat-snooze.ts` |
| Dialling saved machines or laptops | `machines`, `machine_routes`, `project_links` and `hub_children` are empty, `hub.reconnectOnLaunch` is `false`, and no ssh config or key is in its HOME | `ipc/machines.ts`, `hub/hub-launch-reconnect.ts` |
| Phones reaching it, or it pushing to them | all settings are deleted: paired sessions, pairing code, push tokens, phone and web endpoints, install id. Pairing, web client, push and CPU alerts are then set to `false`. Port 8765 is never opened | `backend/mobile-server.ts`, `push/registry.ts`, `backend/web-endpoint.ts` |
| The web client's device key in `~/.switchboard-server` | HOME is a new empty folder | `backend/web-broker-client.ts` |
| Resuming real Claude or Codex chats | only OpenCode chats are kept, and `~/.claude` and `~/.codex` do not exist in its HOME | `projects/session-scanner.ts` |
| Changing a real project | old chats are set to plan mode and answer from a fake model. Every other step uses a scratch project | |
| The owner's OpenCode | its database is a second copy, with no sign-ins. The background service is never used | `opencode/server/database.ts` |
| Saved keys | account env, folders and settings are deleted. The test build has another name, so another keychain entry, and `--use-mock-keychain` | `main/app-identity.ts` |
| Updating itself, or the real app | built with `publish: null`, so it has no update feed | `main/updater.ts` |

One effect stays: at start the test app may become the handler of `code-oss://` links (the return from a sign-in inside the IDE). The real app takes it back at its next start. Do not sign in to an IDE extension during the test.

## Steps

`T` is a new folder outside every repository, for example `/private/tmp/oc2-installed-<date>`.

1. **Build.** `node_modules` in this worktree is a link to the main checkout and packaging rebuilds native modules, so call `own_dependencies` first (about 1.5 GB). Put this in `$T/builder.yml`, with the full paths:

   ```yaml
   extends: <worktree>/electron-builder.yml
   appId: com.tejasnafde.switchboard.oc2test
   productName: Switchboard OC2 Test
   extraMetadata: { name: switchboard-oc2-test }
   publish: null
   protocols: null
   directories: { output: <T>/release }
   mac: { target: dir }
   ```

   Then, under the heavy lock:

   ```sh
   npm run build:fast
   CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --mac dir --arm64 --config $T/builder.yml --publish never
   ```

   Stop if `Contents/Resources/app-update.yml` exists in the built app.

2. **Copy (needs the owner's OK).** Only this step reads his data. It uses SQLite's backup inside one read, so the copy is whole while his app writes, and it refuses when the disk is too full.

   ```sh
   scripts/prepare-installed-test.sh \
     "$HOME/Library/Application Support/switchboard/data/switchboard.db" \
     "$HOME/.local/share/opencode/opencode.db" $T/run
   ```

   Read the row counts it prints. `machines`, `limit_resumes`, `hub_children`, `peer_held_messages` or `queued_turn_rows` in that list means stop. Do not copy `settings.json`, `tls`, `secrets`, `Local Storage` or `auth.json`.

3. **OpenCode for the test app.** Link the 2.6.7 binary to `$T/run/home/.local/bin/opencode`. The newest installed copy runs, so the owner's 1.x stays as it is. Write a `$T/run/home/.config/opencode/opencode.json` with one provider that points to the local fake model. Make the scratch git project `$T/project`.

4. **Start** through Playwright, `executablePath` the built app, `args: ['--use-mock-keychain']`, and only this environment (nothing inherited):

   ```
   HOME=$T/run/home  SB_USER_DATA=$T/run/userdata  SB_E2E_BACKGROUND=1  SHELL=/bin/sh
   PATH=/usr/bin:/bin:/usr/sbin:/sbin  TMPDIR=$T/tmp  LANG=en_US.UTF-8
   XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_CACHE_HOME, XDG_STATE_HOME under $T/run/home
   ```

   Start it once on an empty `userdata` first. If a keychain window appears, or Playwright cannot attach, stop there: neither is tested yet.

5. **Check that it is passive,** before any message is sent:
   - `lsof -nP -a -p <pid of the test app and its children> -iTCP`: loopback listeners only, no 8765.
   - its log in `userdata/logs`: no `limit resume`, hub wake, machine connect or push line.
   - the real app still runs and still listens as before.

6. **Test,** with a screenshot of each result:
   1. Settings > Labs shows the OpenCode 2 server flag on.
   2. An old OpenCode chat opens with its history. In plan mode, "say hello" is answered in the same OpenCode session, and the user's own `opencode.db` keeps its modification time and hash.
   3. New chat in the scratch project, sandbox: a shell command shows a card. Deny keeps the file absent, Allow creates it.
   4. accept-edits: an edit in the project has no card. An edit of `.opencode/plugin/x.js`, of a file outside, and a shell command each have one.
   5. Plan: a write is refused. Full access: the same write runs.
   6. A question card can be answered.
   7. Stop during a long command ends the turn within 3 s, and the next message works.
   8. Two messages sent while a turn runs arrive in order, once each.
   9. A model with no sign-in ends with the line that names the sign-in command.
   10. Kill the chat's `opencode serve` process: the turn ends, and the next message resumes the session.
   11. Quit the test app: no `opencode serve` process of it is left. Start it again: the chats are there, and nothing runs by itself.
   12. Turn the flag off and start it again: the version message is shown for a new chat, old chats still open.

7. **Afterwards.** Quit only the test app, by its process id. `$T` holds a private copy of chats, so the owner deletes it, or tells the agent to.

## What this does not cover

A real provider, a real sign-in, the owner's own OpenCode config and plugins, phones, saved keys being read after an upgrade, and an in-place update of the real app.
