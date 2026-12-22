#!/bin/bash
# Makes a private, passive copy of a Switchboard profile for an installed-build
# test that runs beside the real app. It only reads the two source databases.
#
#   scripts/prepare-installed-test.sh <switchboard.db> <opencode.db> <new folder>
#
# The new folder gets:
#   home/      the test app's HOME: no agent logins, no gh or ssh, no Claude or
#              Codex history, only a copy of the OpenCode database
#   userdata/  SB_USER_DATA, holding nothing but the cleaned database
#
# The copy is cleaned by an allow-list: a table that is not named in KEEP is
# emptied, so a table a later version adds starts empty too. That covers what
# acts by itself (limit resumes, hub children, wakes and outbox, held and queued
# messages, approval cards, worktree and fork recovery, chat moves, the bridge,
# pull request scans) and every saved machine. The settings go the same way,
# with them phones, push tokens, the web client and all saved keys.
set -euo pipefail

app_src=$1 oc_src=$2 dest=$3
sql() { /usr/bin/sqlite3 -batch -bail "$@"; }
fail() { echo "prepare-installed-test: $1" >&2; exit 1; }

[[ $dest = /* ]] || fail "give the new folder as a full path"
[[ ! -e $dest ]] || fail "$dest exists already, pick a new folder"
[[ "$app_src$oc_src$dest" != *[\'%?#]* ]] || fail "a path holds a character this script cannot quote"
[[ -f $app_src && -f $oc_src ]] || fail "a source database is missing"

need_kb=$(( ($(stat -f %z "$app_src") + $(stat -f %z "$oc_src")) * 3 / 1024 + 4 * 1024 * 1024 ))
free_kb=$(df -k "$(dirname "$dest")" | awk 'NR==2 {print $4}')
(( free_kb > need_kb )) || fail "needs $((need_kb / 1024)) MB free, there are $((free_kb / 1024)) MB"

umask 077
mkdir -p "$dest/userdata/data" "$dest/home/.local/share/opencode" "$dest/home/.config/opencode"
app="$dest/userdata/data/switchboard.db"
oc="$dest/home/.local/share/opencode/opencode.db"

# SQLite's own backup. The open read keeps one state of the source for the
# whole copy, so a write by the running app neither tears nor restarts it.
backup() {
  sql "file:$1?mode=ro" "PRAGMA busy_timeout=10000;" "BEGIN;" "SELECT count(*) FROM sqlite_schema;" ".backup '$2'" "COMMIT;" >/dev/null
}
backup "$app_src" "$app"
backup "$oc_src" "$oc"

KEEP="'projects','project_workspaces','conversations','messages','message_revisions','conversation_segments','thread_sessions','provider_instances','db_markers'"
clear=$(sql "$app" "SELECT 'DELETE FROM \"' || name || '\";' FROM sqlite_schema
  WHERE type = 'table' AND name NOT IN ($KEEP) AND name NOT LIKE 'sqlite\_%' ESCAPE '\' AND name NOT LIKE 'messages\_fts%' ESCAPE '\';")

sql "$app" >/dev/null <<SQL
PRAGMA secure_delete = ON;
BEGIN;
$clear
DELETE FROM messages WHERE conversation_id NOT IN (SELECT id FROM conversations WHERE agent_type = 'opencode');
DELETE FROM message_revisions WHERE conversation_id NOT IN (SELECT id FROM conversations WHERE agent_type = 'opencode');
DELETE FROM conversation_segments WHERE conversation_id NOT IN (SELECT id FROM conversations WHERE agent_type = 'opencode');
DELETE FROM thread_sessions WHERE thread_id NOT IN (SELECT id FROM conversations WHERE agent_type = 'opencode');
DELETE FROM conversations WHERE agent_type <> 'opencode';
DELETE FROM projects WHERE path NOT IN (SELECT project_path FROM conversations);
UPDATE conversations SET runtime_mode = 'plan', provider_instance_id = NULL,
  snoozed_until = NULL, snoozed_at = NULL, snooze_pr = NULL, snooze_pr_mark = NULL, woke_at = NULL, woke_reason = NULL,
  pending_handoff_from = NULL, title_request_id = NULL, worktree_creation_id = NULL, move_state = NULL,
  sidebar_role = NULL, follow_suggestions = NULL, worked_worktrees = NULL;
DELETE FROM provider_instances WHERE id <> 'opencode-default';
UPDATE provider_instances SET env_encrypted = NULL, env_keys = NULL, oauth_dir = NULL, config_json = NULL;
INSERT INTO settings (key, value) VALUES
  ('labs.opencode_v2_server', 'true'),
  ('mobilePairing.enabled', 'false'),
  ('webBroker.enabled', 'false'),
  ('pushEnabled', 'false'),
  ('analytics.enabled', 'false'),
  ('machines.cpuAlert.enabled', 'false'),
  ('hub.reconnectOnLaunch', 'false'),
  ('compaction.idleDefault', 'never'),
  ('chat.generateTitles', 'false');
COMMIT;
VACUUM;
SQL

# No sign-in of the user's may be used by the test.
for table in credential account control_account; do
  [[ $(sql "$oc" "SELECT count(*) FROM sqlite_schema WHERE type = 'table' AND name = '$table';") = 0 ]] ||
    sql "$oc" "PRAGMA secure_delete = ON; DELETE FROM \"$table\";" >/dev/null
done

for copy in "$app" "$oc"; do
  state=$(sql "$copy" "PRAGMA quick_check(5);")
  [[ $state = ok ]] || fail "the copy $copy is damaged: $state"
done

echo "Rows left in the copy (every table that is not listed is empty):"
for table in $(sql "$app" "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite\_%' ESCAPE '\' AND name NOT LIKE 'messages\_fts%' ESCAPE '\' ORDER BY name;"); do
  rows=$(sql "$app" "SELECT count(*) FROM \"$table\";")
  [[ $rows = 0 ]] || echo "  $table: $rows"
done
echo "Settings:"
sql "$app" "SELECT '  ' || key || ' = ' || value FROM settings ORDER BY key;"
