# Reclaiming database space

Detail for this part of the code. The root `AGENTS.md` holds the rules that apply everywhere. This is stored user data: a change here is high-risk (root file, "High-risk changes").

Settings > Storage & data > Database has one button. It writes a request, restarts the app, and before anything opens the database (`runPendingReclaimOnDesktop` in `main/index.ts`) the file is rewritten, compared and swapped. **When in doubt the old database stays in use.**

- **The old file is never opened for writing.** `settleClosedDatabase` first moves a crash's write-ahead log into it, as every app start does, and refuses when another process has it open. From then on it is read through a hard link (`switchboard.db.reclaim-<run>-old`), so SQLite puts its side files under that name, and changed only in a clone. `swapIn` compares inode, size and mtime with what `settle` saw and refuses when anything moved.
- **Steps** (`rewrite.ts`): clone, slim stored turns, pack two columns, rebuild the search index, `VACUUM INTO` a new file in `auto_vacuum = INCREMENTAL`, fsync, compare. The desktop runs this in a utility process (`rewrite-process.ts`); only the main process swaps, so an orphaned worker can do no harm.
- **Compare** (`compare.ts`): schema, `integrity_check`, and every row of every table under the same rowid, value and type. Accepted differences: packed `tool_calls` and `attachments_json` that unpack to the same bytes, stored turns that are whole again once the message's values are put back, the `compact_v1` marker. A new intended difference must be added there with its own proof, never by skipping a table.
- **Swap** (`swap.ts`): state file, hard link `switchboard.db.backup-<time>`, rename. There is always a whole file under `switchboard.db`. `recoverReclaim` runs in `getDb` before every open and tells the two sides of the rename apart by inode.
- **Backup** (`backup.ts`): deleted after 3 good starts and 7 days, counted only while the database that replaced it is in use, or by the user. One whose record is lost is found again and only the user deletes it. "Go back to it" swaps the two files, so the replaced one becomes the backup.
- **Stored turns** (`db/envelope-slim.ts`): `mobile_turn_acceptances.envelope_json` of a completed turn loses only values that are equal in its message row or its own key. The one reader left after completion is `canonicalEvent` (`handoff`), and dedupe uses the `payload_hash` column. On a real database 123 envelopes held an image file name the message does not have, 98 another text and 24 had no message, so do not drop fields by name alone.
- **Packed columns** (`db/column-codec.ts`): every read of `messages.tool_calls` or `messages.attachments_json` goes through `decodeStoredText`, every write through `encodeColumnForStorage`. Never use `json_extract`, `json_set` or `LIKE` on them in SQL. New rows are packed only in a database with the `compact_v1` marker, so one that was never reclaimed still opens in an older version.
- **Afterwards** `db/incremental-vacuum.ts` returns freed pages in slices of 256, checked every ten minutes.
- **An older app version** opens a reclaimed database and can write to it. For packed rows it shows no tool cards or diffs, cannot find their text with cmd+F, leaves them out of a fork, export or merge-back, and accepting a diff on one fails without changing it. Text, images, thinking markers and global search are the same. Checked with v0.13.1 on a real database: 114,645 of 123,849 messages with tool cards and 17,669 of 17,707 diffs were hidden, and all came back in this version.
- **Channels** are on `ipcMain` only (`DatabaseStorageChannels`), never on the backend host: no phone, laptop, web client or agent tool reaches them.

## Putting the backup back by hand

With Switchboard closed, in its data folder (macOS: `~/Library/Application Support/switchboard/data`):

1. Move `switchboard.db`, `switchboard.db-wal` and `switchboard.db-shm` to another folder. The last two may not exist. Do not leave them: SQLite would apply that log to the backup.
2. Rename `switchboard.db.backup-<time>` to `switchboard.db`.

Messages written after the reclaim are not in the backup.

## Headless server

It has no page for this. Stop the server, run `out/server/index.cjs` once with `--database-status`, `--reclaim-space`, `--restore-backup` or `--delete-backup` and the server's own `SWITCHBOARD_DATA_DIR` and `SWITCHBOARD_SERVER_DIR`, then start it again (`cli.ts`). It needs Node 22.15 or newer.

## Tests

`storage-reclaim-crash.test.ts` kills a real process at each step (`tests/unit/helpers/reclaim-driver.ts`). `storage-reclaim.test.ts` spoils the new file in twelve ways and expects a refusal. Add a case there for a new kind of stored value.
