#!/usr/bin/env bash
# Leak guard: fails when a pull request adds a blocked term, or carries a
# commit by an identity that is not allowed. See docs/security.md.
#
#   LEAK_GUARD_PATTERNS='...' scripts/leak-guard.sh <base-sha> <head-sha>
#
# LEAK_GUARD_PATTERNS holds one extended regular expression per line, matched
# case-insensitively (`grep -i -E`, as the local git-guard hook does). Blank
# lines and lines that start with `#` are skipped. It checks:
#   - every line the range adds (`git diff base...head`), and added file paths,
#   - every commit message, author name and committer name in base..head,
#   - every author and committer email against ALLOWED_EMAILS.
#
# It never prints a pattern or the text that matched: only the file and line
# (or the commit) and the pattern's number, counted from 1 over the
# non-comment lines.
set -euo pipefail

ALLOWED_EMAILS=(
  nafdetejas@gmail.com
  62633180+tejasnafde@users.noreply.github.com
  '49699333+dependabot[bot]@users.noreply.github.com'
  # android-release.yml commits the version bump as this bot.
  '41898282+github-actions[bot]@users.noreply.github.com'
  noreply@github.com
)

base=${1:?usage: leak-guard.sh <base-sha> <head-sha>}
head=${2:?usage: leak-guard.sh <base-sha> <head-sha>}

if [ -z "${LEAK_GUARD_PATTERNS:-}" ]; then
  echo "::error::The LEAK_GUARD_PATTERNS secret is empty or not set, so nothing can be checked. Set it in Settings > Secrets and variables > Actions, and also under Dependabot (docs/security.md). A pull request from a fork never gets secrets, so it fails here too."
  exit 1
fi

patterns=()
while IFS= read -r line || [ -n "$line" ]; do
  line=${line%$'\r'}
  case "$line" in '' | '#'*) continue ;; esac
  [ -n "${line//[[:space:]]/}" ] || continue
  patterns+=("$line")
done <<<"$LEAK_GUARD_PATTERNS"

if [ "${#patterns[@]}" -eq 0 ]; then
  echo "::error::LEAK_GUARD_PATTERNS holds no patterns (only blank or comment lines)."
  exit 1
fi

# grep exits 2 on a bad expression. Say which one without printing it.
for i in "${!patterns[@]}"; do
  set +e
  grep -i -E -e "${patterns[$i]}" </dev/null >/dev/null 2>&1
  status=$?
  set -e
  if [ "$status" -eq 2 ]; then
    echo "::error::Pattern #$((i + 1)) in LEAK_GUARD_PATTERNS is not a valid extended regular expression."
    exit 1
  fi
done

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# One row per added line: "<file>\t<line>" in where.tsv, the text in text.txt,
# so row N of one is row N of the other. Added and renamed paths are rows too.
git diff --no-color --no-ext-diff --no-renames -U0 "$base...$head" | awk -v where="$work/where.tsv" -v text="$work/text.txt" '
  /^diff --git / { header = 1; next }
  header && /^\+\+\+ / { file = substr($0, 5); sub(/^b\//, "", file); next }
  /^@@ / { header = 0; split($3, a, ","); ln = substr(a[1], 2) + 0; next }
  header { next }
  /^\+/ { print file "\t" ln > where; print substr($0, 2) > text; ln++ }
'
git diff --name-only --diff-filter=AR "$base...$head" | while IFS= read -r path; do
  printf '%s\t(path)\n' "$path" >>"$work/where.tsv"
  printf '%s\n' "$path" >>"$work/text.txt"
done
touch "$work/where.tsv" "$work/text.txt"

# A path that itself holds a blocked term is not printed.
shown_path() {
  local j
  for j in "${!patterns[@]}"; do
    if printf '%s\n' "$1" | grep -a -q -i -E -e "${patterns[$j]}"; then
      echo '(a path that matches)'
      return
    fi
  done
  printf '%s' "$1"
}

found=0
for i in "${!patterns[@]}"; do
  # -n gives the row number; cut drops the matched text before anything prints.
  # -a: GNU grep reports a line with invalid UTF-8 as "binary file matches"
  # and prints no row, which would pass the check.
  rows=$(grep -a -n -i -E -e "${patterns[$i]}" "$work/text.txt" | cut -d: -f1 || true)
  for row in $rows; do
    IFS=$'\t' read -r file ln < <(sed -n "${row}p" "$work/where.tsv")
    file=$(shown_path "$file")
    echo "::error::$file:$ln matches pattern #$((i + 1))"
    found=1
  done
done

allowed() {
  local email
  email=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')
  for ok in "${ALLOWED_EMAILS[@]}"; do
    [ "$email" = "$ok" ] && return 0
  done
  return 1
}

for commit in $(git rev-list "$base..$head"); do
  short=${commit:0:12}
  for role in author committer; do
    if [ "$role" = author ]; then fmt=%ae; else fmt=%ce; fi
    if ! allowed "$(git log -1 --format="$fmt" "$commit")"; then
      # The address itself can be the leak, so it is not printed either.
      echo "::error::commit $short: the $role email is not on the allowed list"
      found=1
    fi
  done
  git log -1 --format='%an%n%cn%n%B' "$commit" >"$work/commit.txt"
  for i in "${!patterns[@]}"; do
    if grep -a -q -i -E -e "${patterns[$i]}" "$work/commit.txt"; then
      echo "::error::commit $short: message or name matches pattern #$((i + 1))"
      found=1
    fi
  done
done

if [ "$found" -ne 0 ]; then
  echo "Leak guard failed. Remove the term (rewrite the commit if it is in a message or an identity) and push again."
  exit 1
fi
echo "Leak guard: ${#patterns[@]} patterns, no matches in $(wc -l <"$work/text.txt" | tr -d ' ') added lines or $(git rev-list --count "$base..$head") commits."
