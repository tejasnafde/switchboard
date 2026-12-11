// Decides which CI jobs a pull request needs, from the files it changes.
//
// Reads changed paths (one per line) on stdin and prints `code=`, `visual=`,
// `desktop=` and `server_archive=` lines for $GITHUB_OUTPUT. With `--platforms` it prints `full=`, `visual=` and
// `matrix=` instead (see testPlatforms below). The rule is a deny-list of files no test or build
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

// Paths that can break the Windows server archive (built on Linux, run on
// Windows): its build and smoke scripts, the dependencies it installs, the
// server entry and the PowerShell that installs it. The release gate always
// builds it; these make a pull request build it too.
const SERVER_ARCHIVE = [
  /^scripts\/(build-server|build-server-archive)\.mjs$/,
  /^scripts\/smoke-server-archive\.ps1$/,
  /^package(-lock)?\.json$/,
  /^src\/server\//,
  /^src\/main\/machines\/windows-remote\.ts$/,
  /^\.github\/workflows\/ci\.yml$/,
]

export function serverArchiveAffected(paths) {
  return paths.some((p) => SERVER_ARCHIVE.some((re) => re.test(p)))
}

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
export const VISUAL_LABEL = 'visual'

/**
 * Which platforms and visual jobs CI runs.
 *
 * While the repository is private (macOS 10x, Windows 2x, Linux 1x):
 * - Pull requests and pushes to main run Linux only unless a PR has `full-ci`.
 * - Visual regression jobs run only on a direct CI `workflow_dispatch` or a PR
 *   with the `visual` label (never on push to main or in the release gate).
 * - `workflow_call` from release.yml passes `callPlatforms`: `release-os` runs
 *   macOS + Windows (when Linux push CI already ran or is being waited on), and
 *   `all` runs all three OSes (when no push CI ran on that commit).
 */
export function testPlatforms({ event, labels, callPlatforms = '' }) {
  if (callPlatforms) {
    const rows = callPlatforms === 'release-os' ? TEST_ROWS.filter((r) => r.os !== 'ubuntu-latest') : TEST_ROWS
    return { full: true, visual: false, matrix: { include: rows } }
  }
  const labelList = labels ?? []
  const full = event === 'workflow_dispatch' || (event === 'pull_request' && labelList.includes(FULL_CI_LABEL))
  const visual = event === 'workflow_dispatch' || (event === 'pull_request' && labelList.includes(VISUAL_LABEL))
  return { full, visual, matrix: { include: full ? TEST_ROWS : TEST_ROWS.filter((r) => r.os === 'ubuntu-latest') } }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2] === '--platforms') {
  const { full, visual, matrix } = testPlatforms({
    event: process.env.CI_EVENT ?? '',
    labels: JSON.parse(process.env.CI_LABELS || 'null'),
    callPlatforms: process.env.CI_CALL_PLATFORMS ?? '',
  })
  process.stdout.write(`full=${full}\nvisual=${visual}\nmatrix=${JSON.stringify(matrix)}\n`)
} else if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const paths = readFileSync(0, 'utf8')
    .split('\n')
    .map((p) => p.trim())
    .filter(Boolean)
  // No diff to read (an empty or unreadable range) must not skip anything.
  const scope = paths.length === 0 ? { code: true, visual: true, desktop: true } : ciScope(paths)
  const archive = paths.length === 0 || serverArchiveAffected(paths)
  process.stdout.write(
    `code=${scope.code}\nvisual=${scope.visual}\ndesktop=${scope.desktop}\nserver_archive=${archive}\n`,
  )
}
