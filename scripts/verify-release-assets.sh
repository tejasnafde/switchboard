#!/usr/bin/env bash
# Usage: verify-release-assets.sh <tag> <owner/repo> <mac|win|server>
# Asserts one platform's install and auto-update assets are on the release and
# that its update manifest names this version (for `server`: the Linux and
# Windows server archives and a SHA256SUMS that lists them). Run by release.yml.
set -euo pipefail
TAG="$1"; REPO="$2"; PLATFORM="$3"
V="${TAG#v}"
case "$PLATFORM" in
  mac) REQUIRED=("Switchboard-${V}-arm64-mac.zip" "Switchboard-${V}-arm64-mac.zip.blockmap" "latest-mac.yml"); MANIFEST=latest-mac.yml ;;
  win) REQUIRED=("Switchboard-Setup-${V}.exe" "Switchboard-${V}-win.zip" "latest.yml"); MANIFEST=latest.yml ;;
  server) REQUIRED=("switchboard-server-${V}-linux-x64.tar.gz" "switchboard-server-${V}-linux-arm64.tar.gz" "switchboard-server-${V}-win32-x64.tar.gz" "SHA256SUMS"); MANIFEST=SHA256SUMS ;;
  *) echo "unknown platform $PLATFORM" >&2; exit 2 ;;
esac

# The Releases API reads through a cache, so retry briefly rather than fail a good release.
missing=""
for attempt in 1 2 3; do
  names="$(gh release view "$TAG" --repo "$REPO" --json assets --jq '.assets[].name')"
  missing=""
  for want in "${REQUIRED[@]}"; do grep -Fxq "$want" <<< "$names" || missing="$missing $want"; done
  [ -z "$missing" ] && break
  echo "attempt $attempt: not yet present:$missing"
  sleep 15
done
if [ -n "$missing" ]; then
  echo "::error::Release $TAG is missing:$missing"
  echo "Clients will not see this version. Re-run the failed build job."
  exit 1
fi

# A manifest that names the wrong version looks like "up to date" to a client.
tmp="$(mktemp -d)"
gh release download "$TAG" --repo "$REPO" --dir "$tmp" --pattern "$MANIFEST" --clobber
y="$tmp/$MANIFEST"
if [ "$PLATFORM" = server ]; then
  # A desktop refuses an archive SHA256SUMS does not list, so a partial file
  # would break every remote install of this version.
  for want in "${REQUIRED[@]:0:3}"; do
    grep -Eq "^[0-9a-f]{64}  ${want}$" "$y" || { echo "::error::SHA256SUMS does not list $want"; cat "$y"; exit 1; }
  done
  echo "SHA256SUMS lists every server archive for ${V}"
  exit 0
fi
grep -q "^version: ${V}$" "$y" || { echo "::error::$MANIFEST does not declare version ${V}"; cat "$y"; exit 1; }
if [ "$PLATFORM" = mac ] && ! grep -q "^minimumSystemVersion: 21.0.0$" "$y"; then
  echo "::error::latest-mac.yml does not protect macOS 11 clients from the Electron 43 runtime floor"
  cat "$y"; exit 1
fi
echo "$MANIFEST declares version ${V}; all $PLATFORM assets present"
