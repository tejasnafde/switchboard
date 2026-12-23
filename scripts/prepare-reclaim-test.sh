#!/bin/bash
# Makes a private, passive copy of a Switchboard profile to try Reclaim space
# on, beside the real app. It only reads the source database.
#
#   scripts/prepare-reclaim-test.sh <switchboard.db> <new folder>
#
# The new folder gets:
#   home/      the test app's HOME: no agent logins, no gh or ssh, no Claude or
#              Codex history
#   userdata/  SB_USER_DATA, holding nothing but the cleaned database
#   project/   an empty git project. Every chat points here
#   offline    runs a program with no network except this machine, and no
#              writes outside the new folder and the system's temp folder
#   rows.sh    prints one line per table, to compare before and after
#
# All chats, messages and stored turns are kept, byte for byte, since those are
# what a reclaim rewrites. Every other table is emptied unless KEEP names it, so
# a table a later version adds starts empty too: limit resumes, hub children,
# wakes and outbox, held and queued messages, approval cards, unfinished forks,
# worktrees and moves, the bridge, pull request scans, saved machines. All
# settings go the same way, with them phones, push tokens and saved keys.
#
# When it fails before the copy is clean, it removes the folder it made.
set -euo pipefail

src=$1 dest=$2
sql() { /usr/bin/sqlite3 -batch -bail "$@"; }
fail() { echo "prepare-reclaim-test: $1" >&2; exit 1; }

[[ $dest = /* ]] || fail "give the new folder as a full path"
[[ ! -e $dest ]] || fail "$dest exists already, pick a new folder"
[[ "$src$dest" != *[\'\"\\%?#]* ]] || fail "a path holds a character this script cannot quote"
[[ -f $src ]] || fail "the source database is missing"
command -v lsof >/dev/null || fail "lsof is missing"

# The copy, a rewritten one next to it, and the clone's changed pages.
need_mb=$(( $(stat -f %z "$src") * 3 / 1048576 + ${KEEP_FREE_MB:-9216} ))
free_mb=$(df -m "$(dirname "$dest")" | awk 'NR==2 {print $4}')
(( free_mb > need_mb )) || fail "needs $need_mb MB free with the reserve of KEEP_FREE_MB, there are $free_mb MB"

umask 077
mkdir "$dest"
dest=$(cd "$dest" && pwd -P)
trap 'rm -rf -- "$dest"' EXIT
trap 'exit 1' HUP INT TERM
mkdir -p "$dest/userdata/data" "$dest/home" "$dest/project" "$dest/tmp"
app="$dest/userdata/data/switchboard.db"

# SQLite's own backup, inside one read: a write by the running app neither
# tears nor restarts it. A WAL database that was closed cleanly has no -wal and
# -shm, and a read-only open cannot make them: `immutable` reads it as it is,
# which is safe only while no process has it open.
in_use() { [[ -n $(lsof -t -- "$1" 2>/dev/null || true) ]]; }
mode="mode=ro" before=""
if [[ $(xxd -s 18 -l 1 -p "$src") = 02 && ! -e $src-wal && ! -e $src-shm ]]; then
  in_use "$src" && fail "$src is open in a program but has no WAL files, try again"
  mode="immutable=1" before=$(stat -f '%z %Fm %i' "$src")
fi
sql "file:$src?$mode" "PRAGMA busy_timeout=10000;" "BEGIN;" "SELECT count(*) FROM sqlite_schema;" ".backup '$app'" "COMMIT;" >/dev/null
if [[ -n $before ]]; then
  [[ $before = $(stat -f '%z %Fm %i' "$src") && ! -e $src-wal ]] && ! in_use "$src" ||
    fail "a program opened $src during the copy, try again"
fi

tables() {
  sql "$app" "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite\_%' ESCAPE '\'
    AND name NOT LIKE 'messages\_fts%' ESCAPE '\' ORDER BY name;"
}
kept_rows() { sql "$app" "SELECT (SELECT count(*) FROM messages), (SELECT count(*) FROM mobile_turn_acceptances), (SELECT count(*) FROM conversations);"; }
rows=$(kept_rows)

KEEP=" conversations messages message_revisions mobile_turn_acceptances conversation_segments thread_sessions provider_instances db_markers "
# Built first: a failed listing must stop the script, not leave tables full.
all=$(tables)
[[ -n $all ]] || fail "the copy has no tables"
clear=""
for table in $all; do
  [[ $KEEP = *" $table "* ]] || clear+="DELETE FROM \"$table\";"$'\n'
done

# No VACUUM: the reclaim must meet the pages as the real file has them.
sql "$app" >/dev/null <<SQL
PRAGMA secure_delete = ON;
BEGIN;
$clear
INSERT INTO projects (path, name) VALUES ('$dest/project', 'project');
UPDATE conversations SET project_path = '$dest/project', worktree_path = NULL, worktree_branch = NULL, worktree_id = NULL,
  execution_root_revision = NULL, provider_instance_id = NULL, runtime_mode = 'plan',
  snoozed_until = NULL, snoozed_at = NULL, snooze_pr = NULL, snooze_pr_mark = NULL, woke_at = NULL, woke_reason = NULL,
  pending_handoff_from = NULL, title_request_id = NULL, worktree_creation_id = NULL, move_state = NULL,
  sidebar_role = NULL, follow_suggestions = NULL, worked_worktrees = NULL;
UPDATE provider_instances SET env_encrypted = NULL, env_keys = NULL, oauth_dir = NULL, config_json = NULL;
INSERT INTO settings (key, value) VALUES
  ('tour.autoplay', 'false'),
  ('mobilePairing.enabled', 'false'),
  ('webBroker.enabled', 'false'),
  ('pushEnabled', 'false'),
  ('analytics.enabled', 'false'),
  ('analytics.noticeSeen', 'true'),
  ('machines.cpuAlert.enabled', 'false'),
  ('hub.reconnectOnLaunch', 'false'),
  ('compaction.idleDefault', 'never'),
  ('chat.generateTitles', 'false');
COMMIT;
PRAGMA wal_checkpoint(TRUNCATE);
SQL
[[ $(kept_rows) = "$rows" ]] || fail "a message, turn or chat got lost while cleaning"
[[ $(sql "$app" "PRAGMA integrity_check(5);") = ok ]] || fail "the copy is damaged"

# No network except loopback. Name lookups go through a unix socket, so that one
# is refused too. No writes outside the folder: old diff cards still name real
# project files, which Revert or Reject would change. Every program it starts
# inherits this.
cat >"$dest/loopback.sb" <<SB
(version 1)
(allow default)
(deny network-outbound)
(allow network-outbound (remote ip "localhost:*"))
(allow network-outbound (remote unix-socket))
(deny network-outbound (literal "/private/var/run/mDNSResponder"))
(deny file-write*)
(allow file-write* (subpath "$dest") (subpath "/dev") (subpath "/private/var/folders"))
SB
printf '#!/bin/bash\nexec /usr/bin/sandbox-exec -f %q "$@"\n' "$dest/loopback.sb" >"$dest/offline"

# Counts and sums only, never text. Give it a database file that no app has open.
cat >"$dest/rows.sh" <<'SH'
#!/bin/bash
set -euo pipefail
# A read-only open cannot make the WAL files that a clean close removes.
mode=mode=ro
[[ -e $1-wal ]] || mode=immutable=1
/usr/bin/sqlite3 -batch -bail "file:$1?$mode" "
  SELECT 'messages', count(*), sum(length(content)), sum(coalesce(length(images), 0)), count(tool_calls), count(attachments_json), max(rowid) FROM messages;
  SELECT 'turns', count(*), count(envelope_json), max(accepted_at) FROM mobile_turn_acceptances;
  SELECT 'chats', count(*), max(updated_at) FROM conversations;
  PRAGMA integrity_check(5);"
SH
chmod 700 "$dest/offline" "$dest/rows.sh"

git init -q "$dest/project"
git -C "$dest/project" -c user.name=test -c user.email=test@example.com -c core.hooksPath=/dev/null \
  -c commit.gpgsign=false commit -q --allow-empty -m "start"
trap - EXIT HUP INT TERM

echo "Rows in the copy (every table that is not listed is empty):"
for table in $all; do
  n=$(sql "$app" "SELECT count(*) FROM \"$table\";")
  [[ $n = 0 ]] || echo "  $table: $n"
done
echo "Settings:"
sql "$app" "SELECT '  ' || key || ' = ' || value FROM settings ORDER BY key;"
