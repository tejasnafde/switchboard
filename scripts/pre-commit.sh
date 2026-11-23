#!/bin/sh
# Switchboard pre-commit hook.
# Installed into .git/hooks/pre-commit by scripts/install-hooks.mjs (runs
# by `npm run setup`, or by `npm install` when install scripts are on).
#
# Steps, fail-fast:
#   1. Format staged files (oxfmt), then deslop-lint staged TS files
#      (catches new `as any`, useless catches,
#      etc. - pre-existing violations are tracked separately via
#      `npm run lint`).
#   2. Run the test suite.
#
# `SB_SKIP_TESTS=1 git commit ...` skips step 2 only; format and lint still
# run. Use it rather than `--no-verify`, which also skips the global git-guard
# hook that runs before this one.

set -e

echo "==> format and deslop-lint staged files..."
# Serial: the format and lint globs overlap, and parallel tasks on one file race.
npx --no-install lint-staged --concurrent false

if [ "${SB_SKIP_TESTS:-}" = 1 ]; then
  echo "==> SB_SKIP_TESTS=1: skipping the test suite."
  exit 0
fi

echo "==> running tests..."
# git runs hooks with GIT_DIR (and GIT_INDEX_FILE, GIT_OBJECT_DIRECTORY...) pointing at
# this repository. A test that shells out to git in its own temp repo then
# edits THIS repo instead: one set core.bare=true for every worktree, and the
# fixtures' `git config user.name "Switchboard Test"` became the author of
# every commit from 2026-08-24 on. Tests never need the hook's git context.
unset $(git rev-parse --local-env-vars)
# Half the cores: several agent worktrees commit at once on one Mac, and a full
# worker pool each pushed the load past 100, which timed out unrelated tests.
if node -e "const Database = require('better-sqlite3'); new Database(':memory:').close()" >/dev/null 2>&1; then
  npm test -- --maxWorkers=50%
else
  echo "better-sqlite3 is rebuilt for Electron; splitting tests by native runtime..."
  npx --no-install vitest run --maxWorkers=50% \
    --exclude tests/unit/durable-turn-acceptance.test.ts \
    --exclude tests/unit/turn-acceptance-store.test.ts
  ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron ./node_modules/vitest/vitest.mjs run \
    tests/unit/durable-turn-acceptance.test.ts \
    tests/unit/turn-acceptance-store.test.ts
fi

echo "All pre-commit checks passed."
