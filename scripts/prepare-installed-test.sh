#!/bin/bash
# Makes a private, passive copy of a Switchboard profile for an installed-build
# test that runs beside the real app. It only reads the two source databases.
#
#   scripts/prepare-installed-test.sh <switchboard.db> <opencode.db> <new folder>
#
# The new folder gets:
#   home/      the test app's HOME: no agent logins, no gh or ssh, no Claude or
#              Codex history, a cleaned copy of the OpenCode database, and an
#              OpenCode config that allows only a fake model on this machine
#   userdata/  SB_USER_DATA, holding nothing but the cleaned database
#   project/   an empty git project. Every kept chat points here
#   offline    runs a program with no network except this machine
#
# The app copy is cleaned by an allow-list: a table that is not named in KEEP is
# emptied, so a table a later version adds starts empty too. That covers what
# acts by itself (limit resumes, hub children, wakes and outbox, held and queued
# messages, approval cards, worktree and fork recovery, chat moves, the bridge,
# pull request scans) and every saved machine. The settings go the same way,
# with them phones, push tokens, the web client and all saved keys.
#
# When it fails before both copies are clean, it removes the folder it made.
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
mkdir "$dest"
dest=$(cd "$dest" && pwd -P)
trap 'rm -rf -- "$dest"' EXIT
trap 'exit 1' HUP INT TERM
mkdir -p "$dest/userdata/data" "$dest/home/.local/share/opencode" "$dest/home/.config/opencode" "$dest/project"
app="$dest/userdata/data/switchboard.db"
oc="$dest/home/.local/share/opencode/opencode.db"
project="$dest/project"

# SQLite's own backup. The open read keeps one state of the source for the
# whole copy, so a write by the running app neither tears nor restarts it.
#
# A WAL database that was closed cleanly has no -wal and -shm, and a read-only
# open cannot make them. `immutable` reads it as it is, which is safe only while
# no process has it open, so that is checked before and after.
backup() {
  local src=$1 mode="mode=ro" before=""
  if [[ $(xxd -s 18 -l 1 -p "$src") = 02 && ! -e $src-wal && ! -e $src-shm ]]; then
    in_use "$src" && fail "$src is open in a program but has no WAL files, try again"
    mode="immutable=1" before=$(stat -f '%z %Fm %i' "$src")
  fi
  sql "file:$src?$mode" "PRAGMA busy_timeout=10000;" "BEGIN;" "SELECT count(*) FROM sqlite_schema;" ".backup '$2'" "COMMIT;" >/dev/null
  if [[ -n $before ]]; then
    [[ $before = $(stat -f '%z %Fm %i' "$src") && ! -e $src-wal ]] && ! in_use "$src" ||
      fail "a program opened $src during the copy, try again"
  fi
}
in_use() { [[ -n $(lsof -t -- "$1" 2>/dev/null || true) ]]; }
command -v lsof >/dev/null || fail "lsof is missing"

check() {
  local state
  state=$(sql "$1" "PRAGMA quick_check(5);")
  [[ $state = ok ]] || fail "the copy $1 is damaged: $state"
}

# The app's copy is cleaned before the second copy starts.
backup "$app_src" "$app"

KEEP="'conversations','messages','message_revisions','conversation_segments','thread_sessions','provider_instances','db_markers'"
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
INSERT INTO projects (path, name) VALUES ('$project', 'project');
UPDATE conversations SET project_path = '$project', worktree_path = NULL, worktree_branch = NULL, worktree_id = NULL,
  execution_root_revision = NULL, parent_conversation_id = NULL,
  model = 'mock/m', reasoning_effort = NULL, provider_options_json = NULL,
  runtime_mode = 'plan', provider_instance_id = NULL,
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
INSERT INTO messages_fts (messages_fts) VALUES ('rebuild');
VACUUM;
PRAGMA wal_checkpoint(TRUNCATE);
SQL
check "$app"

# OpenCode's copy: no sign-in, secret or work that starts by itself, no chat
# that a server would share or take up again, and only the fake model, since
# OpenCode's own free models answer without a sign-in. 1.x lacks many of these.
backup "$oc_src" "$oc"
has() { [[ $(sql "$oc" "SELECT count(*) FROM pragma_table_info('$1') WHERE name = '$2';") = 1 ]]; }
{
  echo "PRAGMA secure_delete = ON; BEGIN;"
  for table in credential account account_state control_account env_secret automation session_inbox session_input \
    job machine artifact session_share permission project_directory worktree; do
    [[ $(sql "$oc" "SELECT count(*) FROM sqlite_schema WHERE type = 'table' AND name = '$table';") = 0 ]] ||
      echo "DELETE FROM \"$table\";"
  done
  ! has kv key || echo "DELETE FROM kv WHERE key LIKE 'wellknown:%';"
  for table in session session_v2; do
    has $table model || continue
    echo "UPDATE $table SET model = '{\"id\":\"m\",\"providerID\":\"mock\"}', directory = '$project', path = NULL, share_url = NULL, workspace_id = NULL;"
    ! has $table time_suspended || echo "UPDATE $table SET time_suspended = NULL;"
  done
  ! has project worktree || echo "UPDATE project SET worktree = '$project', sandboxes = '[]', commands = NULL;"
  if has message data; then
    echo "UPDATE message SET data = json_set(data, '$.model.providerID', 'mock', '$.model.modelID', 'm') WHERE json_type(data, '$.model') = 'object';"
    echo "UPDATE message SET data = json_set(data, '$.providerID', 'mock', '$.modelID', 'm') WHERE json_type(data, '$.providerID') = 'text';"
  fi
  ! has session_message data ||
    echo "UPDATE session_message SET data = json_set(data, '$.model.providerID', 'mock', '$.model.id', 'm') WHERE json_type(data, '$.model') = 'object';"
  echo "COMMIT; VACUUM; PRAGMA wal_checkpoint(TRUNCATE);"
} >"$dest/clean-opencode.sql"
sql "$oc" <"$dest/clean-opencode.sql" >/dev/null
check "$oc"

# The fake model listens on this machine only (step 3 of the test).
cat >"$dest/home/.config/opencode/opencode.json" <<'JSON'
{
  "$schema": "https://opencode.ai/config.json",
  "enabled_providers": ["mock"],
  "model": "mock/m",
  "share": "disabled",
  "provider": {
    "mock": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Mock",
      "options": { "baseURL": "http://127.0.0.1:18765/v1", "apiKey": "x" },
      "models": { "m": { "name": "m", "limit": { "context": 100000, "output": 8000 }, "tool_call": true } }
    }
  }
}
JSON

# No network except loopback. Name lookups go through a unix socket, so that one
# is refused too. Every program it starts inherits this.
cat >"$dest/loopback.sb" <<'SB'
(version 1)
(allow default)
(deny network-outbound)
(allow network-outbound (remote ip "localhost:*"))
(allow network-outbound (remote unix-socket))
(deny network-outbound (literal "/private/var/run/mDNSResponder"))
SB
printf '#!/bin/bash\nexec /usr/bin/sandbox-exec -f %q "$@"\n' "$dest/loopback.sb" >"$dest/offline"
chmod 700 "$dest/offline"

git init -q "$project"
git -C "$project" -c user.name=test -c user.email=test@example.com -c core.hooksPath=/dev/null \
  -c commit.gpgsign=false commit -q --allow-empty -m "start"
trap - EXIT HUP INT TERM

echo "Rows left in the copy (every table that is not listed is empty):"
for table in $(sql "$app" "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite\_%' ESCAPE '\' AND name NOT LIKE 'messages\_fts%' ESCAPE '\' ORDER BY name;"); do
  rows=$(sql "$app" "SELECT count(*) FROM \"$table\";")
  [[ $rows = 0 ]] || echo "  $table: $rows"
done
echo "Settings:"
sql "$app" "SELECT '  ' || key || ' = ' || value FROM settings ORDER BY key;"
