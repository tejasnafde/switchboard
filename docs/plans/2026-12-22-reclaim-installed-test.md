# Reclaim space: installed-build test on a copy

The owner said yes to a copy of his database for this test. An agent runs it. The owner's Switchboard stays open and is not touched. `T` is a new folder outside every repository, for example `/private/tmp/reclaim-installed-<date>`.

## Why it cannot act as the real app

| Risk | What stops it |
|---|---|
| Two apps on one profile | `SB_USER_DATA` is set before the single-instance lock, so the test app has its own profile and lock |
| Taking focus or covering the screen | `SB_E2E_BACKGROUND=1` |
| Resuming a chat, a limit resume, hub children, wakes, held and queued messages, approval cards, unfinished forks, worktrees and moves, the bridge, pull request scans | `scripts/prepare-reclaim-test.sh` empties every table that is not on its keep list, and clears the snooze, hub, handoff and worktree columns of the chats. Stored turns are kept as history: at start the app only deletes `reserved` ones, and it never sends one again |
| Sending a chat to a real provider | `SB_DEMO_ADAPTER=1` makes every agent the scripted demo adapter, `offline` refuses every connection that is not to this machine, and its HOME has no login |
| Saved machines, phones, push, the web client | their tables and all settings are emptied, then switched off; no ssh key in HOME; port 8765 is never opened |
| Saved keys | account env, folders and settings are deleted. Another app name means another keychain entry, and `--use-mock-keychain` |
| Changing a real project | every chat points at one empty scratch project, in plan mode. Old diff cards still name real files, so `offline` refuses every write outside `$T/run` and the system's temp folder |
| Updating itself or the real app | built with `publish: null` |

One effect stays: the test app may become the handler of `code-oss://` links until the real app starts again.

## Result (2026-12-23, build of 1c66cc68c, macOS arm64)

Passed on a copy with 409,066 messages in 2,096 chats. The copy is deleted.

- 1,992 MB became 1,248 MB in about 4 minutes. Free disk fell by about 2.5 GB at most.
- A separate script that shares no code with the reclaim compared every row of every table: 134,405 packed values and 11,306 slimmed turns unpack to the old ones, nothing else differs. Six searches give the same rows in the same order.
- The app returned the same content for all 2,095 old chats before and after (by hash), with 127,109 tool calls, 17,856 diffs and 3,987 images. One chat with 130,877 messages cannot load in full in either file (`Invalid string length`), which is not from this change.
- A new message, a fork and accepting a packed diff work. A fork leaves out tool cards with or without a reclaim.
- Going back, forward and back again took 26 to 92 seconds each, and the later message was there or gone as the card says.
- `kill -9` at 30% of "Compressing tool results": the next start was on the old database, with "It stopped before it finished", no work files, and every original message unchanged.
- No connection except loopback before and after the app restarted itself.

## Steps

Free disk: about 0.6 GB for the build, 2 GB for the copy and 3.3 GB for the reclaim. With a reserve of 9 GB that is 15 GB free before step 2. The script refuses below that (`KEEP_FREE_MB` changes the reserve).

1. **Build**, under the heavy lock, with real `node_modules` in the worktree (`own_dependencies`; a linked folder packs an app that cannot start). `$T/builder.yml` is the whole `electron-builder.yml` without its `protocols` block (electron-builder refuses `protocols: null`), with the test app's own values:

   ```sh
   T=$T node -e '
     const { load, dump } = require("js-yaml"), fs = require("fs"), T = process.env.T
     const { protocols, ...config } = load(fs.readFileSync("electron-builder.yml", "utf8"))
     fs.writeFileSync(`${T}/builder.yml`, dump({
       ...config,
       appId: "com.tejasnafde.switchboard.reclaimtest",
       productName: "Switchboard Reclaim Test",
       extraMetadata: { name: "switchboard-reclaim-test" },
       publish: null,
       npmRebuild: false,
       directories: { ...config.directories, output: `${T}/release` },
       mac: { ...config.mac, target: "dir" },
     }))'
   npm run build:fast
   CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --mac dir --arm64 --config $T/builder.yml --publish never
   ```

   Stop if `Contents/Resources/app-update.yml` exists, or if `npx asar list <app>/Contents/Resources/app.asar | grep -c '^/node_modules/fs-extra$'` is not 1.

2. **Copy.** Only this step reads the owner's data, through SQLite's own backup.

   ```sh
   scripts/prepare-reclaim-test.sh "$HOME/Library/Application Support/switchboard/data/switchboard.db" $T/run
   ```

   A script stopped with `kill -9` cannot clean up: `$T/run` then holds a private copy, so delete it by hand.

   Read the row counts. Only these tables may be listed: `conversation_segments`, `conversations`, `db_markers`, `message_revisions`, `messages`, `mobile_turn_acceptances`, `projects` (1), `provider_instances`, `settings` (10), `thread_sessions`. Then `$T/run/rows.sh $T/run/userdata/data/switchboard.db > $T/before.txt`.

3. **Start** through Playwright. `executablePath` is a two-line script, `exec $T/run/offline "<built app>/Contents/MacOS/Switchboard Reclaim Test" "$@"`, and the arguments are `--no-sandbox --use-mock-keychain --remote-debugging-port=<free port>`. The app restarts itself, so attach over CDP on that port, as `e2e/database-reclaim.e2e.mjs` does. Only this environment:

   ```
   HOME=$T/run/home  SB_USER_DATA=$T/run/userdata  SB_E2E_BACKGROUND=1  SB_DEMO_ADAPTER=1
   SHELL=/bin/sh  PATH=/usr/bin:/bin:/usr/sbin:/sbin  TMPDIR=$T/run/tmp  LANG=en_US.UTF-8
   ```

   Start it once on an empty folder as `SB_USER_DATA` first. `fetch('https://example.com')` must fail there. A keychain window, an error dialog or an answer from outside means stop, and close the app by its process id.

4. **Check that it is passive:** `lsof -nP -a -p <test pids> -iTCP` shows loopback only and no 8765; its log in `userdata/logs` has no limit resume, hub wake, machine connect or push line.

5. **Before the reclaim:** open one old chat with tool cards, a diff and an image. Note the chat, and how many results a search for `error` gives. Send "hello" in a new chat: the demo agent answers.

6. **Reclaim.** Settings > Storage & data > Database > Reclaim space, then Restart and reclaim. Expect a progress window for one to two minutes and "The database went from ... to ...". The app has restarted itself, so repeat step 4 on its new process ids. Then:
   1. The chat of step 5 shows the same tool cards, diff and image. The search gives the same number.
   2. Send a message, fork a chat, and on an old diff card choose Keep all. Never Revert or Reject: the card names a real project file.
   3. Quit the app. `rows.sh` on `switchboard.db.backup-*` gives the rows of `before.txt` plus step 5. `rows.sh` on `switchboard.db` gives those plus point 2, and `ok` as the last line on both.

7. **Go back.** Start, send "between", then Go back to it. The new message is gone from the chat. The card says that newer messages are only in the kept file, and that it stays until deleted. The delete dialog says it too. Cancel that dialog.

8. **Go back again**, and "between" is there. Go back once more, Delete backup now, and reclaim again.

9. **Stop it in the middle.** Go back, delete the backup, start a reclaim, and `kill -9` the test app during "Compressing tool results". Start it: "Space was not reclaimed", every chat is there, and no `switchboard.db.reclaim-*` file is left.

10. **Afterwards.** Quit only the test app, by its process id. Check that the owner's app still runs. `$T` holds a private copy of his chats, so the owner deletes it, or tells the agent to.

## What this does not cover

A signed build, an update in place of the real app, Windows and Linux, a disk that cannot clone files, a real power loss, and the seven days until a backup goes by itself.
