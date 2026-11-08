import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  acceptedNewBuild,
  appStoreConnectJwt,
  buildAndSubmitIos,
  closedTrainReason,
  iosSubmitProfile,
  newestUploadedDate,
  planIosRelease,
  waitForAcceptedBuild,
} from '../../scripts/ios-release.mjs'

const sha = 'a'.repeat(40)
const id = '12345678-1234-1234-1234-123456789abc'
const build = {
  id,
  status: 'FINISHED',
  platform: 'IOS',
  distribution: 'STORE',
  buildProfile: 'store',
  gitCommitHash: sha,
  app: { id: 'efbb89d9-210f-4584-bf62-8186cd5fb476' },
  appIdentifier: 'app.tn07.switchboard',
  isForIosSimulator: false,
}
const api =
  (status = 'ahead', green = true) =>
  async (path: string) => {
    if (path === 'commits/main') return { sha: 'b'.repeat(40) }
    if (path.startsWith('compare/')) return { status }
    return {
      workflow_runs: green ? [{ head_sha: sha, head_branch: 'main', event: 'push', conclusion: 'success' }] : [],
    }
  }

describe('TestFlight dispatch', () => {
  it('binds submit credentials without changing the build profile or source config', () => {
    const config = {
      build: { store: { distribution: 'store' } },
      submit: { store: { ios: { ascAppId: '6824965919', ascApiKeyPath: '$ASC_API_KEY_PATH' } } },
    }
    const env = { ASC_API_KEY_PATH: '/private/key.p8', ASC_API_KEY_ID: 'key-id', ASC_API_KEY_ISSUER_ID: 'issuer' }
    const bound = iosSubmitProfile(config, env)
    expect(bound.build).toEqual(config.build)
    expect(bound.submit.store.ios).toMatchObject({
      ascAppId: '6824965919',
      ascApiKeyPath: '/private/key.p8',
      ascApiKeyId: 'key-id',
      ascApiKeyIssuerId: 'issuer',
    })
    expect(config.submit.store.ios.ascApiKeyPath).toBe('$ASC_API_KEY_PATH')
    expect(() => iosSubmitProfile(config, {})).toThrow('credentials')
  })
  it('accepts an immutable main ancestor with successful main push CI', async () => {
    expect(await planIosRelease(sha, api())).toBe(sha)
  })
  it.each(['branch', 'a'.repeat(39), `${sha}\n`])('rejects non-SHA input %s', async (value) => {
    await expect(planIosRelease(value, api())).rejects.toThrow('SHA')
  })
  it('refuses a branch-only commit or missing successful main CI', async () => {
    await expect(planIosRelease(sha, api('diverged'))).rejects.toThrow('main')
    await expect(planIosRelease(sha, api('ahead', false))).rejects.toThrow('CI')
  })
  it('defaults to a real store build with frozen credentials and no submission', async () => {
    const calls: string[][] = []
    const run = async (args: string[]) => {
      calls.push(args)
      return args[0] === 'build' ? JSON.stringify([build]) : '{}'
    }
    expect(await buildAndSubmitIos(sha, run)).toBe(id)
    expect(calls.map((args) => args[0])).toEqual(['submit:status', 'build'])
    expect(calls[1]).toContain('--freeze-credentials')
    expect(calls[1]).not.toContain('--auto-submit')
  })
  it('submits only the exact successful build ID when deliberately enabled', async () => {
    const calls: string[][] = []
    await buildAndSubmitIos(
      sha,
      async (args: string[]) => {
        calls.push(args)
        return JSON.stringify([build])
      },
      false,
    )
    expect(calls[2]).toEqual([
      'submit',
      '--platform',
      'ios',
      '--profile',
      'store',
      '--id',
      id,
      '--non-interactive',
      '--wait',
    ])
    expect(calls[2]).not.toContain('--latest')
  })
  it.each([
    { status: 'ERRORED' },
    { gitCommitHash: 'c'.repeat(40) },
    { platform: 'ANDROID' },
    { distribution: 'INTERNAL' },
    { buildProfile: 'preview' },
    { app: { id: 'other-project' } },
    { appIdentifier: 'another.app' },
    { isForIosSimulator: true },
  ])('never submits an unexpected build %j', async (override) => {
    const calls: string[] = []
    await expect(
      buildAndSubmitIos(
        sha,
        async (args: string[]) => {
          calls.push(args[0])
          return JSON.stringify([{ ...build, ...override }])
        },
        false,
      ),
    ).rejects.toThrow('build')
    expect(calls).not.toContain('submit')
  })
  it('does not retry a build or submit whose outcome is unknown', async () => {
    const calls: string[] = []
    await expect(
      buildAndSubmitIos(
        sha,
        async (args: string[]) => {
          calls.push(args[0])
          if (args[0] === 'submit') throw new Error('timeout')
          return JSON.stringify([build])
        },
        false,
      ),
    ).rejects.toThrow('timeout')
    expect(calls).toEqual(['submit:status', 'build', 'submit'])
  })
})

describe('App Store version train', () => {
  const version = (versionString: string, state: Record<string, string>) => ({
    attributes: { versionString, ...state },
  })

  it('refuses a marketing version Apple has already released, under either state attribute', () => {
    expect(closedTrainReason('0.4.2', [version('0.4.2', { appStoreState: 'READY_FOR_SALE' })])).toContain(
      'closed that pre-release train',
    )
    expect(closedTrainReason('0.4.2', [version('0.4.2', { appVersionState: 'READY_FOR_DISTRIBUTION' })])).toContain(
      'closed that pre-release train',
    )
  })

  it('allows a marketing version that is still in preparation, and one Apple has never seen', () => {
    expect(closedTrainReason('0.4.3', [version('0.4.3', { appVersionState: 'PREPARE_FOR_SUBMISSION' })])).toBeNull()
    expect(closedTrainReason('0.4.3', [version('0.4.2', { appStoreState: 'READY_FOR_SALE' })])).toBeNull()
    expect(closedTrainReason('0.4.3', [])).toBeNull()
  })

  it('refuses rather than passing a version whose state it cannot read', () => {
    expect(() => closedTrainReason('0.4.3', [version('0.4.3', {})])).toThrow('no state attribute')
  })

  it('orders uploads by instant, not by the text Apple sends', () => {
    expect(
      newestUploadedDate([
        { attributes: { uploadedDate: '2026-11-05T23:23:58-08:00' } },
        { attributes: { uploadedDate: '2026-11-06T06:00:00Z' } },
        { attributes: {} },
      ]),
    ).toBe('2026-11-05T23:23:58-08:00')
    expect(newestUploadedDate([])).toBe('')
  })

  it('counts only an upload newer than the one the train held before the submission', () => {
    expect(acceptedNewBuild('2026-11-06T07:23:58Z', '2026-11-08T09:02:00Z')).toBe(true)
    expect(acceptedNewBuild('2026-11-06T07:23:58Z', '2026-11-06T07:23:58Z')).toBe(false)
    expect(acceptedNewBuild('2026-11-06T07:23:58Z', '')).toBe(false)
    expect(acceptedNewBuild('', '2026-11-08T09:02:00Z')).toBe(true)
  })

  const fakeClock = () => {
    let elapsed = 0
    return {
      now: () => elapsed,
      waits: [] as number[],
      wait(this: { waits: number[] }, ms: number) {
        this.waits.push(ms)
        elapsed += ms
        return Promise.resolve()
      },
    }
  }

  it('waits for Apple to list the upload, then gives up rather than reporting success', async () => {
    const clock = fakeClock()
    const wait = (ms: number) => clock.wait.call(clock, ms)
    let reads = 0
    expect(
      await waitForAcceptedBuild(
        '2026-11-06T07:23:58Z',
        async () => (++reads < 3 ? '2026-11-06T07:23:58Z' : '2026-11-08T09:02:00Z'),
        { deadlineMs: 300_000, wait, now: clock.now },
      ),
    ).toEqual({ uploadedDate: '2026-11-08T09:02:00Z', lastError: null })
    expect(clock.waits).toEqual([20_000, 20_000])
  })

  it('gives up on the deadline, not on a count of reads', async () => {
    const clock = fakeClock()
    const wait = (ms: number) => clock.wait.call(clock, ms)
    expect(
      await waitForAcceptedBuild('2026-11-06T07:23:58Z', async () => '2026-11-06T07:23:58Z', {
        deadlineMs: 60_000,
        wait,
        now: clock.now,
      }),
    ).toEqual({ uploadedDate: '', lastError: null })
    expect(clock.waits).toEqual([20_000, 20_000, 20_000])
  })

  it('treats a failed read as Apple being unavailable, and reports the last one that failed', async () => {
    const clock = fakeClock()
    const wait = (ms: number) => clock.wait.call(clock, ms)
    let reads = 0
    expect(
      await waitForAcceptedBuild(
        '2026-11-06T07:23:58Z',
        async () => {
          if (++reads < 3) throw new Error('503')
          return '2026-11-08T09:02:00Z'
        },
        { deadlineMs: 300_000, wait, now: clock.now },
      ),
    ).toEqual({ uploadedDate: '2026-11-08T09:02:00Z', lastError: null })
    const later = fakeClock()
    const givenUp = await waitForAcceptedBuild(
      '',
      async () => {
        throw new Error('503')
      },
      { deadlineMs: 20_000, wait: (ms: number) => later.wait.call(later, ms), now: later.now },
    )
    expect(givenUp.uploadedDate).toBe('')
    expect((givenUp.lastError as Error).message).toBe('503')
  })

  it('signs a key-bound App Store Connect token and refuses an incomplete credential set', () => {
    const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    }) as string
    const env = { ASC_API_KEY_PATH: '/private/key.p8', ASC_API_KEY_ID: 'key-id', ASC_API_KEY_ISSUER_ID: 'issuer' }
    const token = appStoreConnectJwt(env, () => key, 1_762_592_400_000)
    const parts = token.split('.')
    const [head, body] = parts.slice(0, 2).map((part) => JSON.parse(Buffer.from(part, 'base64url').toString()))
    expect(head).toEqual({ alg: 'ES256', kid: 'key-id', typ: 'JWT' })
    expect(body).toEqual({ iss: 'issuer', iat: 1_762_592_400, exp: 1_762_593_300, aud: 'appstoreconnect-v1' })
    expect(parts).toHaveLength(3)
    expect(() => appStoreConnectJwt({ ...env, ASC_API_KEY_ID: '' }, () => key)).toThrow('incomplete')
  })
})
