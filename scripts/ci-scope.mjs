// Decides which CI jobs a pull request needs, from the files it changes.
//
// Reads changed paths (one per line) on stdin and prints `code=` and `visual=`
// lines for $GITHUB_OUTPUT. With `--platforms` it prints `full=` and `matrix=`
// instead (see testPlatforms below). The rule is a deny-list of files no test or build
// reads: anything not on it runs the whole suite, so a new kind of file costs a
// CI run rather than slipping past one. Root unit tests read workflow files and
// Android sources, which is why neither is on the list.

import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const NON_CODE = [
  /\.md$/,
  /^docs\//,
  /^LICENSE$/,
  /^\.editorconfig$/,
  /^\.coderabbit\.yaml$/,
  /^\.github\/ISSUE_TEMPLATE\//,
  /^\.github\/dependabot\.yml$/,
]

// Paths the screenshot job can see a change from. Everything else in a code
// change (Android, mobile, scripts) cannot move a desktop pixel.
const VISUAL = [
  /^src\//,
  /^e2e\//,
  /^resources\//,
  /^build\//,
  /^package(-lock)?\.json$/,
  /^electron\.vite\.config\.ts$/,
  /^\.github\/workflows\/ci\.yml$/,
]

// Paths that can change what the packaged desktop app contains. Same shape as
// the rule above: a deny-list, so a new kind of file cuts a release rather than
// being skipped by one. `PACKAGED` wins over it, for the two files that are
// documents and are also copied into the app bundle (electron-builder.yml's
// extraResources).
const PACKAGED = [/^LICENSE$/, /^THIRD_PARTY_NOTICES\.md$/]
const NOT_PACKAGED = [
  /\.md$/,
  /^docs\//,
  /^\.editorconfig$/,
  /^\.coderabbit\.yaml$/,
  /^\.gitattributes$/,
  /^\.gitignore$/,
  /^\.gitleaks\.toml$/,
  /^\.oxfmtrc\.json$/,
  /^knip\.jsonc$/,
  /^vitest\.config\.ts$/,
  /^tsconfig[^/]*\.json$/,
  /^\.github\//,
  /^tests\//,
  /^e2e\//,
  /^apps\//,
  // scripts/ is CI and operator tooling, except the one that builds the
  // headless server bundle that ships inside the app (out/server).
  /^scripts\/(?!build-server\.mjs$)/,
]

/** Can these paths change the packaged desktop app, and so deserve a release? */
export function desktopAffected(paths) {
  return paths.some((p) => PACKAGED.some((re) => re.test(p)) || !NOT_PACKAGED.some((re) => re.test(p)))
}

export function ciScope(paths) {
  const code = paths.filter((p) => !NON_CODE.some((re) => re.test(p)))
  return {
    code: code.length > 0,
    visual: code.some((p) => VISUAL.some((re) => re.test(p))),
    desktop: desktopAffected(paths),
  }
}

// The test job's rows. Shard counts differ per OS on purpose: Windows is the
// slowest and gets three; macOS keeps one, because this plan allows five
// concurrent macOS jobs and the three screenshot jobs already take three.
const TEST_ROWS = [
  { os: 'ubuntu-latest', shard: 1, shards: 2 },
  { os: 'ubuntu-latest', shard: 2, shards: 2 },
  { os: 'macos-15', shard: 1, shards: 1 },
  { os: 'windows-latest', shard: 1, shards: 3 },
  { os: 'windows-latest', shard: 2, shards: 3 },
  { os: 'windows-latest', shard: 3, shards: 3 },
]

export const FULL_CI_LABEL = 'full-ci'

/**
 * Which platforms the test job runs on. While the repository is private,
 * macOS minutes count 10x and Windows 2x, so a pull request runs only the
 * Linux rows unless it carries the `full-ci` label. Every other event (a push
 * to main, release.yml's workflow_call, workflow_dispatch) runs all of them.
 */
export function testPlatforms({ event, labels }) {
  const full = event !== 'pull_request' || (labels ?? []).includes(FULL_CI_LABEL)
  return { full, matrix: { include: full ? TEST_ROWS : TEST_ROWS.filter((r) => r.os === 'ubuntu-latest') } }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2] === '--platforms') {
  const { full, matrix } = testPlatforms({
    event: process.env.CI_EVENT ?? '',
    labels: JSON.parse(process.env.CI_LABELS || 'null'),
  })
  process.stdout.write(`full=${full}\nmatrix=${JSON.stringify(matrix)}\n`)
} else if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const paths = readFileSync(0, 'utf8')
    .split('\n')
    .map((p) => p.trim())
    .filter(Boolean)
  // No diff to read (an empty or unreadable range) must not skip anything.
  const scope = paths.length === 0 ? { code: true, visual: true, desktop: true } : ciScope(paths)
  process.stdout.write(`code=${scope.code}\nvisual=${scope.visual}\ndesktop=${scope.desktop}\n`)
}
