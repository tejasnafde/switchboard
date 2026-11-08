import { execFileSync } from 'node:child_process'
import { createSign } from 'node:crypto'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export async function planIosRelease(sha, api) {
  if (!/^[0-9a-f]{40}$/.test(sha) || sha.includes('\n')) throw new Error('Choose a full immutable main SHA')
  const main = await api('commits/main')
  const comparison = await api(`compare/${sha}...${main.sha}`)
  if (!['ahead', 'identical'].includes(comparison.status)) throw new Error('Selected SHA is not on main')
  const runs = await api(
    `actions/workflows/ci.yml/runs?head_sha=${sha}&branch=main&event=push&status=success&per_page=1`,
  )
  if (
    !runs.workflow_runs.some(
      (run) =>
        run.head_sha === sha && run.head_branch === 'main' && run.event === 'push' && run.conclusion === 'success',
    )
  )
    throw new Error('Selected main SHA has no successful main push CI')
  return sha
}

export async function buildAndSubmitIos(sha, run, dryRun = true) {
  await run(['submit:status', '--platform', 'ios', '--profile', 'store', '--json', '--non-interactive'])
  const result = JSON.parse(
    await run([
      'build',
      '--platform',
      'ios',
      '--profile',
      'store',
      '--non-interactive',
      '--freeze-credentials',
      '--wait',
      '--json',
    ]),
  )
  const build = result.length === 1 ? result[0] : null
  if (
    !build ||
    !/^[0-9a-f-]{36}$/.test(build.id) ||
    build.status !== 'FINISHED' ||
    build.platform !== 'IOS' ||
    build.distribution !== 'STORE' ||
    build.buildProfile !== 'store' ||
    build.gitCommitHash !== sha ||
    build.app?.id !== 'efbb89d9-210f-4584-bf62-8186cd5fb476' ||
    build.appIdentifier !== 'app.tn07.switchboard' ||
    build.isForIosSimulator !== false
  )
    throw new Error('Unexpected or incomplete EAS store build; no submission was made')
  if (!dryRun)
    await run(['submit', '--platform', 'ios', '--profile', 'store', '--id', build.id, '--non-interactive', '--wait'])
  return build.id
}

const ASC_APP_ID = '6824965919'
const ASC_BASE_URL = 'https://api.appstoreconnect.apple.com'

/**
 * Apple closes a pre-release train once its App Store version is released, and
 * every later build carrying that CFBundleShortVersionString is refused at
 * delivery. EAS Submit reported FINISHED for such a refusal on 2026-11-08, so
 * the lane looked green while Apple held no build at all. Read the train before
 * a build number is spent.
 *
 * Apple is moving appStoreState to appVersionState and the two spell a released
 * version differently, so both are read. A row with neither is a shape this
 * script cannot judge, and it refuses rather than passing a train it did not
 * actually check.
 */
const RELEASED_VERSION_STATES = [
  'READY_FOR_SALE',
  'READY_FOR_DISTRIBUTION',
  'REPLACED_WITH_NEW_VERSION',
  'REMOVED_FROM_SALE',
  'DEVELOPER_REMOVED_FROM_SALE',
]

export function closedTrainReason(marketingVersion, appStoreVersions) {
  const rows = appStoreVersions.filter((version) => version.attributes?.versionString === marketingVersion)
  const unreadable = rows.find((version) => !version.attributes?.appVersionState && !version.attributes?.appStoreState)
  if (unreadable)
    throw new Error(
      `App Store Connect reported version ${marketingVersion} with no state attribute, so whether Apple still accepts builds of it could not be read. Check the version in App Store Connect before dispatching again.`,
    )
  const released = rows.find((version) =>
    [version.attributes.appVersionState, version.attributes.appStoreState].some(
      (state) => state && RELEASED_VERSION_STATES.includes(state),
    ),
  )
  if (!released) return null
  const state = released.attributes.appVersionState ?? released.attributes.appStoreState
  return `App Store version ${marketingVersion} is ${state}, so Apple has closed that pre-release train and refuses every further build of it. Raise expo.version in apps/mobile/app.json.`
}

/**
 * Apple stamps uploadedDate in its own offset, so these are ordered by instant
 * rather than by text.
 */
export function newestUploadedDate(builds) {
  let newest = ''
  for (const build of builds) {
    const uploaded = build.attributes?.uploadedDate
    if (uploaded && (!newest || Date.parse(uploaded) > Date.parse(newest))) newest = uploaded
  }
  return newest
}

export function acceptedNewBuild(before, after) {
  if (!after) return false
  return !before || Date.parse(after) > Date.parse(before)
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

/**
 * Apple listed build 8 about a minute after EAS reported its submission
 * finished, so a single read right after submit proves nothing, and a read that
 * throws is Apple being unavailable rather than Apple holding no build. The
 * caller gets the last read error so a failure can say which of the two it saw.
 * The bound is elapsed time, not a count of reads: a read that hangs must not
 * push the answer past the job's own timeout.
 */
export async function waitForAcceptedBuild(
  before,
  readNewest,
  { deadlineMs = 15 * 60_000, wait = sleep, now = Date.now } = {},
) {
  const until = now() + deadlineMs
  let lastError = null
  for (;;) {
    try {
      const newest = await readNewest()
      lastError = null
      if (acceptedNewBuild(before, newest)) return { uploadedDate: newest, lastError }
    } catch (error) {
      lastError = error
    }
    if (now() >= until) return { uploadedDate: '', lastError }
    await wait(20_000)
  }
}

function assertAscCredentials(env) {
  if (!env.ASC_API_KEY_PATH || !env.ASC_API_KEY_ID || !env.ASC_API_KEY_ISSUER_ID)
    throw new Error('ASC submit credentials are incomplete')
}

export function appStoreConnectJwt(env, readKey, now = Date.now()) {
  assertAscCredentials(env)
  const issued = Math.floor(now / 1000)
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const head = encode({ alg: 'ES256', kid: env.ASC_API_KEY_ID, typ: 'JWT' })
  const body = encode({ iss: env.ASC_API_KEY_ISSUER_ID, iat: issued, exp: issued + 900, aud: 'appstoreconnect-v1' })
  const signer = createSign('SHA256')
  signer.update(`${head}.${body}`)
  const signature = signer.sign({ key: readKey(env.ASC_API_KEY_PATH), dsaEncoding: 'ieee-p1363' }, 'base64url')
  return `${head}.${body}.${signature}`
}

const TRANSIENT_ASC_STATUSES = [429, 500, 502, 503, 504]

class TransientAscError extends Error {}

/**
 * A token per request, because the confirm poll outlives any one of them, and a
 * deadline per request, because a connection Apple accepts and never answers
 * would otherwise hold the step until the job itself is killed.
 */
async function ascRead(path, env) {
  const token = appStoreConnectJwt(env, (keyPath) => readFileSync(keyPath, 'utf8'))
  let response
  try {
    response = await fetch(`${ASC_BASE_URL}${path}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    })
  } catch (error) {
    throw new TransientAscError(`App Store Connect did not answer ${path}: ${error.message}`)
  }
  if (response.ok) return (await response.json()).data ?? []
  const answer = `App Store Connect answered ${response.status} for ${path}`
  if (TRANSIENT_ASC_STATUSES.includes(response.status)) throw new TransientAscError(answer)
  throw new Error(answer)
}

/** A 5xx, a 429 or a dropped connection is Apple being busy, not an answer. */
async function ascGet(path, env, { attempts = 3, wait = sleep } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await ascRead(path, env)
    } catch (error) {
      if (attempt >= attempts || !(error instanceof TransientAscError)) throw error
      await wait(5_000)
    }
  }
}

/**
 * Both reads name the exact rows they want. An unfiltered page would put the
 * answer behind Apple's paging, where a miss reads the same as an open train.
 * The builds read also asks Apple for the newest first, so the one page it
 * takes holds the newest upload even on a train with more rows than the page.
 */
function ascClient(env) {
  assertAscCredentials(env)
  const query = (pairs) =>
    pairs.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&')
  return {
    appStoreVersions: (marketingVersion) =>
      ascGet(
        `/v1/apps/${ASC_APP_ID}/appStoreVersions?${query([
          ['filter[versionString]', marketingVersion],
          ['filter[platform]', 'IOS'],
          ['limit', '20'],
        ])}`,
        env,
      ),
    trainBuilds: (marketingVersion) =>
      ascGet(
        `/v1/builds?${query([
          ['filter[app]', ASC_APP_ID],
          ['filter[preReleaseVersion.version]', marketingVersion],
          ['sort', '-uploadedDate'],
          ['limit', '200'],
        ])}`,
        env,
      ),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2]
  const sha = process.env.SOURCE_SHA
  const dryRun = process.env.DRY_RUN !== 'false'
  if (!dryRun && process.env.GITHUB_REF !== 'refs/heads/main') throw new Error('Real submission must dispatch main')
  if (mode === 'plan') {
    const api = async (path) =>
      JSON.parse(
        execFileSync('gh', ['api', `repos/${process.env.GITHUB_REPOSITORY}/${path}`], {
          encoding: 'utf8',
          timeout: 30_000,
        }),
      )
    await planIosRelease(sha, api)
    appendFileSync(process.env.GITHUB_OUTPUT, `sha=${sha}\n`)
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `Pinned iOS source: ${sha}. Main push CI passed. Dry run: ${dryRun}.\n`,
    )
  } else if (mode === 'train' || mode === 'confirm') {
    const cwd = resolve(process.argv[3])
    const marketingVersion = JSON.parse(readFileSync(resolve(cwd, 'app.json'), 'utf8')).expo.version
    const asc = ascClient(process.env)
    if (mode === 'train') {
      const reason = closedTrainReason(marketingVersion, await asc.appStoreVersions(marketingVersion))
      if (reason) throw new Error(reason)
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        `uploaded_before=${newestUploadedDate(await asc.trainBuilds(marketingVersion))}\n`,
      )
    } else {
      const before = process.env.UPLOADED_BEFORE ?? ''
      const { uploadedDate, lastError } = await waitForAcceptedBuild(before, async () =>
        newestUploadedDate(await asc.trainBuilds(marketingVersion)),
      )
      if (!uploadedDate)
        throw new Error(
          `App Store Connect still lists no ${marketingVersion} build newer than the one the train held before this submission. The submission was made and its build number is spent, so do not dispatch again blind: Apple either refused the delivery, which EAS still reports as a finished submission, or has not listed the build yet.${lastError ? ` The last read of App Store Connect failed: ${lastError.message}` : ''}`,
        )
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `App Store Connect accepted a ${marketingVersion} build at ${uploadedDate}.\n`,
      )
    }
  } else if (mode === 'build') {
    const cwd = resolve(process.argv[3])
    const app = JSON.parse(readFileSync(resolve(cwd, 'app.json'), 'utf8')).expo
    const eas = JSON.parse(readFileSync(resolve(cwd, 'eas.json'), 'utf8'))
    if (
      app.ios.bundleIdentifier !== 'app.tn07.switchboard' ||
      app.extra.eas.projectId !== 'efbb89d9-210f-4584-bf62-8186cd5fb476' ||
      eas.build.store.distribution !== 'store' ||
      eas.submit.store.ios.ascAppId !== ASC_APP_ID
    )
      throw new Error('Unexpected iOS store identity or profile')
    const submitConfig = iosSubmitProfile(eas, process.env)
    const easFile = resolve(cwd, 'eas.json')
    const original = readFileSync(easFile)
    const run = async (args) => {
      const bindProfile = args[0] === 'submit' || args[0] === 'submit:status'
      if (bindProfile) writeFileSync(easFile, JSON.stringify(submitConfig, null, 2) + '\n')
      try {
        return execFileSync('eas', args, {
          cwd,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'inherit'],
          maxBuffer: 10 * 1024 * 1024,
          timeout: (args[0] === 'build' ? 100 : args[0] === 'submit' ? 20 : 2) * 60_000,
        })
      } catch {
        throw new Error(`EAS ${args[0]} failed; inspect its dashboard before retrying`)
      } finally {
        if (bindProfile) writeFileSync(easFile, original)
      }
    }
    const id = await buildAndSubmitIos(sha, run, dryRun)
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `${dryRun ? 'Dry run: built, did not submit' : 'Submitted to TestFlight'} EAS build ${id} from ${sha}. App Store review remains manual.\n`,
    )
  } else throw new Error('Choose plan, train, build or confirm')
}

export function iosSubmitProfile(config, env) {
  if (!env.ASC_API_KEY_PATH || !env.ASC_API_KEY_ID || !env.ASC_API_KEY_ISSUER_ID)
    throw new Error('ASC submit credentials are incomplete')
  const bound = structuredClone(config)
  Object.assign(bound.submit.store.ios, {
    ascApiKeyPath: env.ASC_API_KEY_PATH,
    ascApiKeyId: env.ASC_API_KEY_ID,
    ascApiKeyIssuerId: env.ASC_API_KEY_ISSUER_ID,
  })
  return bound
}
