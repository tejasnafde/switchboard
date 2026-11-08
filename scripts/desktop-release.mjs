import { execFileSync } from 'node:child_process'
import { appendFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { desktopAffected } from './ci-scope.mjs'

const TAG_RE = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/

/**
 * The version a merge releases: the latest desktop release with its patch
 * raised. A tag is never reused, so an abandoned release that left its tag
 * behind is stepped over rather than overwritten.
 */
export function nextPatchVersion(latestTag, tags = []) {
  const parts = TAG_RE.exec(latestTag)
  if (!parts) throw new Error(`Latest release does not have a desktop version: ${latestTag}`)
  const [, major, minor] = parts
  const taken = new Set(tags)
  let patch = Number(parts[3]) + 1
  while (taken.has(`v${major}.${minor}.${patch}`)) patch += 1
  return `${major}.${minor}.${patch}`
}

/** The body of the CHANGELOG's Unreleased section, without its heading. */
export function unreleasedSection(changelog) {
  const lines = changelog.split('\n')
  const start = lines.findIndex((line) => /^##\s+Unreleased\s*$/.test(line))
  if (start === -1) return ''
  const after = lines.slice(start + 1)
  const end = after.findIndex((line) => /^##\s/.test(line))
  return (end === -1 ? after : after.slice(0, end)).join('\n').trim()
}

/**
 * What the CHANGELOG gained since the released tag. main keeps one Unreleased
 * section for ever (branch protection refuses a commit from a workflow), so a
 * release that printed that whole section would repeat every older entry. The
 * difference against the section as it stood at the last tag is exactly what
 * this release adds. Sub-headings are kept only when something new sits under
 * them.
 */
/**
 * The entries of one Unreleased section, each as its whole text: a bullet plus
 * the lines that continue it. Comparing single lines would drop a wrapped
 * entry's subject while keeping its continuation.
 */
function changelogGroups(section) {
  const groups = []
  for (const line of section.split('\n')) {
    const text = line.trim()
    if (!text) continue
    if (/^###\s/.test(text)) {
      groups.push({ heading: line, entries: [] })
      continue
    }
    if (groups.length === 0) groups.push({ heading: null, entries: [] })
    const entries = groups[groups.length - 1].entries
    // A line that does not open a bullet continues the one above it.
    if (/^[-*]\s/.test(text) || entries.length === 0) entries.push(line)
    else entries[entries.length - 1] += `\n${line}`
  }
  return groups
}

export function newChangelogEntries(before, after) {
  const previous = new Set(
    changelogGroups(unreleasedSection(before)).flatMap(({ entries }) => entries.map((entry) => entry.trim())),
  )
  return changelogGroups(unreleasedSection(after))
    .map(({ heading, entries }) => ({ heading, entries: entries.filter((entry) => !previous.has(entry.trim())) }))
    .filter((group) => group.entries.length > 0)
    .map((group) => [group.heading, ...group.entries].filter((line) => line !== null).join('\n'))
    .join('\n\n')
    .trim()
}

export async function planDesktopRelease(version, api, expectedSha = '') {
  if (!/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(version) || version.includes('\n')) {
    throw new Error('Choose a version in X.Y.Z form, without a v prefix')
  }
  const { tag_name: latest } = await api('releases/latest')
  const previous = /^v([0-9]+)\.([0-9]+)\.([0-9]+)$/.exec(latest)
  if (!previous) throw new Error('Latest release does not have a desktop version')
  const parts = version.split('.').map(BigInt)
  const old = previous.slice(1).map(BigInt)
  const difference = parts.findIndex((part, index) => part !== old[index])
  if (difference === -1 || parts[difference] < old[difference]) {
    throw new Error(`Choose a version newer than ${latest}`)
  }
  const { sha } = await api('commits/main')
  if (expectedSha && expectedSha !== sha) throw new Error('Main changed since the reviewed dry run; run a new dry run')
  const tag = `v${version}`
  const tags = await api(`git/matching-refs/tags/${tag}`)
  if (tags.some(({ ref }) => ref === `refs/tags/${tag}`)) throw new Error(`Tag ${tag} already exists`)
  // Main CI must have STARTED on this commit, not finished: the platform
  // builds run beside it and only the publish job waits for it to pass
  // (release.yml's ci_wait). A commit whose CI already failed, or never ran at
  // all, still fails the dispatch here rather than after nine minutes of
  // packaging.
  const { workflow_runs: runs } = await api(
    `actions/workflows/ci.yml/runs?head_sha=${sha}&branch=main&event=push&per_page=100`,
  )
  const own = runs.filter((run) => run.head_sha === sha && run.head_branch === 'main' && run.event === 'push')
  const passed = own.some((run) => run.status === 'completed' && run.conclusion === 'success')
  if (!passed && !own.some((run) => run.status !== 'completed')) {
    throw new Error(`Main CI has not started on ${sha}, or it failed there; retry once it is running`)
  }
  return { sha, version, tag }
}

/**
 * The plan for a merge that main CI has just passed. No version is chosen by
 * hand: it is the latest release with its patch raised. A merge that cannot
 * change the packaged app (documents, CI, tests, the phone apps) releases
 * nothing, so the version only moves when the app does.
 */
export async function planContinuousRelease({ api, sha, readChangelog }) {
  const { tag_name: latest } = await api('releases/latest')
  const refs = await api('git/matching-refs/tags/v')
  const tags = refs.map(({ ref }) => ref.replace('refs/tags/', ''))
  const version = nextPatchVersion(latest, tags)
  const comparison = await api(`compare/${latest}...${sha}`)
  const changed = comparison.files ?? []
  // Both ends of a rename: a packaged file moved into docs/ leaves the app
  // without it, and only the destination would say so.
  const files = changed.flatMap(({ filename, previous_filename: from }) => (from ? [filename, from] : [filename]))
  // The compare API stops listing at 300 files. Releasing is the safe side of
  // a list this long: it cannot be a documentation-only merge.
  const release = changed.length >= 300 || desktopAffected(files)
  const entries = release ? newChangelogEntries(await readChangelog(latest), await readChangelog(sha)) : ''
  // A GitHub release body stops at 125,000 characters; this repo writes long
  // entries, so cut well before that and say where the rest is.
  const notes =
    entries.length > 60_000 ? `${entries.slice(0, 60_000)}\n\nTrimmed here. CHANGELOG.md has every entry.` : entries
  return { sha, version, tag: `v${version}`, release, notes, since: latest }
}

const writeOutputs = (plan) =>
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    Object.entries(plan)
      .filter(([key]) => key !== 'notes')
      .map(([key, value]) => `${key}=${value}\n`)
      .join(''),
  )

const githubApi = async (path) =>
  JSON.parse(
    execFileSync('gh', ['api', `repos/${process.env.GITHUB_REPOSITORY}/${path}`], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    }),
  )

// The raw media type, not the JSON one: that empties `content` for a file over
// 1 MB, and this CHANGELOG is 400 KB and grows with every merge.
const readChangelogAt = async (ref) =>
  execFileSync(
    'gh',
    [
      'api',
      '-H',
      'Accept: application/vnd.github.raw',
      `repos/${process.env.GITHUB_REPOSITORY}/contents/CHANGELOG.md?ref=${ref}`,
    ],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  )

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.env.RELEASE_MODE === 'auto') {
  const plan = await planContinuousRelease({
    api: githubApi,
    sha: process.env.RELEASE_SHA,
    readChangelog: readChangelogAt,
  })
  writeOutputs(plan)
  writeFileSync(process.env.RELEASE_NOTES_FILE, plan.notes ? `${plan.notes}\n` : '')
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    plan.release
      ? `Continuous release **${plan.tag}** at \`${plan.sha}\`, since ${plan.since}.\n\n${plan.notes || '_No changelog entries._'}\n`
      : `No desktop release: nothing since ${plan.since} changes the packaged app.\n`,
  )
} else if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (
    process.env.DRY_RUN !== 'true' &&
    (process.env.GITHUB_REF !== 'refs/heads/main' ||
      process.env.GITHUB_SHA !== process.env.EXPECTED_SHA ||
      !/^[a-f0-9]{40}$/.test(process.env.EXPECTED_SHA ?? ''))
  ) {
    throw new Error('A real release requires workflow ref main and expected_sha from the reviewed dry run')
  }
  // An empty version asks for the same patch bump the automatic path takes, so
  // a dispatch does not have to read the releases page to name the next one.
  let version = process.env.VERSION
  if (!version) {
    const { tag_name: latest } = await githubApi('releases/latest')
    const refs = await githubApi('git/matching-refs/tags/v')
    version = nextPatchVersion(
      latest,
      refs.map(({ ref }) => ref.replace('refs/tags/', '')),
    )
  }
  const plan = await planDesktopRelease(version, githubApi, process.env.EXPECTED_SHA)
  writeOutputs(plan)
  writeFileSync(
    process.env.RELEASE_NOTES_FILE,
    `${newChangelogEntries(await readChangelogAt((await githubApi('releases/latest')).tag_name), await readChangelogAt(plan.sha))}\n`,
  )
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `Desktop release plan: **${plan.tag}** at \`${plan.sha}\`. Main push CI passed. Workflow: ${process.env.GITHUB_REF} at ${process.env.GITHUB_SHA}. Branch dry runs validate proposed workflow code; repeat on main before a real release. Dry run: **${process.env.DRY_RUN}**.\n`,
  )
}
