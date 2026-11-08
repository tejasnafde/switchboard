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
 */
const RELEASED_APP_STORE_STATES = [
  'READY_FOR_SALE',
  'REPLACED_WITH_NEW_VERSION',
  'REMOVED_FROM_SALE',
  'DEVELOPER_REMOVED_FROM_SALE',
]

export function closedTrainReason(marketingVersion, appStoreVersions) {
  const released = appStoreVersions.find(
    (version) =>
      version?.attributes?.versionString === marketingVersion &&
      RELEASED_APP_STORE_STATES.includes(version?.attributes?.appStoreState),
  )
  if (!released) return null
  return `App Store version ${marketingVersion} is ${released.attributes.appStoreState}, so Apple has closed that pre-release train and refuses every further build of it. Raise expo.version in apps/mobile/app.json.`
}

/**
 * Apple stamps uploadedDate in its own offset, so these are ordered by instant
 * rather than by text.
 */
export function newestUploadedDate(builds) {
  const dates = builds
    .map((build) => build?.attributes?.uploadedDate)
    .filter((date) => typeof date === 'string' && Number.isFinite(Date.parse(date)))
    .sort((left, right) => Date.parse(left) - Date.parse(right))
  return dates.at(-1) ?? ''
}

export function acceptedNewBuild(before, after) {
  if (!after) return false
  return !before || Date.parse(after) > Date.parse(before)
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

/**
 * Apple listed build 8 about a minute after EAS reported the submission
 * finished, so a single read right after submit proves nothing.
 */
export async function waitForAcceptedBuild(before, readNewest, { attempts = 24, wait = sleep } = {}) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const newest = await readNewest()
    if (acceptedNewBuild(before, newest)) return newest
    if (attempt < attempts - 1) await wait(20_000)
  }
  return ''
}

export function appStoreConnectJwt(env, readKey, now = Date.now()) {
  if (!env.ASC_API_KEY_PATH || !env.ASC_API_KEY_ID || !env.ASC_API_KEY_ISSUER_ID)
    throw new Error('ASC submit credentials are incomplete')
  const issued = Math.floor(now / 1000)
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const head = encode({ alg: 'ES256', kid: env.ASC_API_KEY_ID, typ: 'JWT' })
  const body = encode({ iss: env.ASC_API_KEY_ISSUER_ID, iat: issued, exp: issued + 900, aud: 'appstoreconnect-v1' })
  const signer = createSign('SHA256')
  signer.update(`${head}.${body}`)
  const signature = signer.sign({ key: readKey(env.ASC_API_KEY_PATH), dsaEncoding: 'ieee-p1363' }, 'base64url')
  return `${head}.${body}.${signature}`
}

async function ascGet(path, token) {
  const response = await fetch(`${ASC_BASE_URL}${path}`, { headers: { authorization: `Bearer ${token}` } })
  if (!response.ok) throw new Error(`App Store Connect answered ${response.status} for ${path}`)
  return response.json()
}

function ascClient(env) {
  const token = appStoreConnectJwt(env, (path) => readFileSync(path, 'utf8'))
  return {
    appStoreVersions: async () => (await ascGet(`/v1/apps/${ASC_APP_ID}/appStoreVersions?limit=20`, token)).data ?? [],
    trainBuilds: async (marketingVersion) =>
      (
        await ascGet(
          `/v1/builds?filter%5Bapp%5D=${ASC_APP_ID}&filter%5BpreReleaseVersion.version%5D=${encodeURIComponent(marketingVersion)}&sort=-uploadedDate&limit=20`,
          token,
        )
      ).data ?? [],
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
      const reason = closedTrainReason(marketingVersion, await asc.appStoreVersions())
      if (reason) throw new Error(reason)
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        `uploaded_before=${newestUploadedDate(await asc.trainBuilds(marketingVersion))}\n`,
      )
    } else {
      const before = process.env.UPLOADED_BEFORE ?? ''
      const after = await waitForAcceptedBuild(before, async () =>
        newestUploadedDate(await asc.trainBuilds(marketingVersion)),
      )
      if (!after)
        throw new Error(
          `App Store Connect holds no new ${marketingVersion} build after the submission. EAS reporting a finished submission does not mean Apple accepted the upload; read the EAS submission and the Apple delivery before retrying.`,
        )
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `App Store Connect accepted a ${marketingVersion} build at ${after}.\n`,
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
