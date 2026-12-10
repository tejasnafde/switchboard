#!/usr/bin/env bash
# Usage: smoke-server-archive.sh <archive.tar.gz> <version>
# Runs a server archive on this Linux machine the way a remote would: no Node
# from the host, a fresh HOME, the native modules loaded by the bundled Node,
# both CLIs started, and the server answering `server:version` over WebSocket.
# Run by release.yml on the x64 archive before anything is published.
set -euo pipefail
ARCHIVE="$1"; V="$2"
WORK="$(mktemp -d)"
trap 'kill "${SP:-}" 2>/dev/null || true; rm -rf "$WORK"' EXIT
mkdir -p "$WORK/home" "$WORK/release"
tar -xzf "$ARCHIVE" -C "$WORK/release" --strip-components=1
R="$WORK/release"
N="$R/node/bin/node"
[ "$(cat "$R/version")" = "$V" ] || { echo "::error::archive holds version $(cat "$R/version"), not $V"; exit 1; }
(cd "$R" && env -i HOME="$WORK/home" PATH=/usr/bin:/bin "$N" -e \
  "require('better-sqlite3')(':memory:').prepare('select 1').get(); require('node-pty').spawn('/bin/true', [], {})")
ARCH="$(uname -m | sed 's/aarch64/arm64/;s/x86_64/x64/')"
"$R/node_modules/@anthropic-ai/claude-agent-sdk-linux-$ARCH/claude" --version
env -i HOME="$WORK/home" PATH="/usr/bin:/bin:$R/node/bin" "$R/node_modules/.bin/codex" --version
PORT=37190
TOKEN=smoke-token
env -i HOME="$WORK/home" PATH="/usr/bin:/bin" SWITCHBOARD_REMOTE=1 PORT="$PORT" SWITCHBOARD_TOKEN="$TOKEN" \
  "$N" "$R/index.cjs" > "$WORK/server.log" 2>&1 &
SP=$!
for _ in $(seq 1 30); do
  if HT="$TOKEN" WANT="$V" "$N" -e "
    const w = new WebSocket('ws://127.0.0.1:$PORT/?token=' + process.env.HT)
    setTimeout(() => process.exit(1), 3000)
    w.onopen = () => w.send(JSON.stringify({ k: 'req', id: 1, ch: 'server:version', args: [] }))
    w.onmessage = (e) => { const f = JSON.parse(String(e.data)); process.exit(f.ok && f.result === process.env.WANT ? 0 : 1) }
    w.onerror = () => process.exit(1)" 2>/dev/null; then
    echo "server $V answered on the bundled Node"
    exit 0
  fi
  kill -0 "$SP" 2>/dev/null || break
  sleep 1
done
echo "::error::server $V from $ARCHIVE did not answer"
tail -n 40 "$WORK/server.log"
exit 1
