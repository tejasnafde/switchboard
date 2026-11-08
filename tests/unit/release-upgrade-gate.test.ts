import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const artifactBuildCompleted = require('../../build/artifactBuildCompleted.js') as (
  event: Record<string, unknown>,
) => Promise<void> | void

describe('Desktop release compatibility gate', () => {
  it('declares the app bundle minimum as macOS 12', () => {
    const config = readFileSync(resolve('electron-builder.yml'), 'utf8')
    expect(config).toMatch(/minimumSystemVersion:\s*['"]12\.0['"]/)
  })

  it('fails release verification if the published macOS feed loses its Darwin floor', () => {
    const verify = readFileSync(resolve('scripts/verify-release-assets.sh'), 'utf8')
    expect(verify).toContain('^minimumSystemVersion: 21.0.0$')
  })

  it('creates one draft before the platform builds and exposes it only after the macOS assets verify', () => {
    const workflow = readFileSync(resolve('.github/workflows/release.yml'), 'utf8')
    const prepareAt = workflow.indexOf('prepare_release:')
    const buildAt = workflow.indexOf('\n  build_mac:')
    const publishJob = workflow.slice(workflow.indexOf('\n  publish:'))

    expect(prepareAt).toBeGreaterThan(-1)
    expect(prepareAt).toBeLessThan(buildAt)
    expect(workflow).toContain('gh release create "$TAG" --repo "$REPO" --draft')
    expect(workflow).toContain('needs: [ci_status, prepare_release]')
    expect(publishJob).toContain('needs: [ci_status, gate, ci_wait, build_mac, build_win]')
    expect(publishJob.indexOf('verify-release-assets.sh')).toBeGreaterThan(-1)
    expect(publishJob.indexOf('gh release edit "$TAG" --repo "$REPO" --draft=false --latest')).toBeGreaterThan(
      publishJob.indexOf('verify-release-assets.sh'),
    )
  })

  // v0.9.138 was Latest for an hour with no Windows assets, so every Windows
  // client saw a release it could not install and no update.
  it('asserts both platforms before the release becomes visible', () => {
    const workflow = readFileSync(resolve('.github/workflows/release.yml'), 'utf8')
    const publishJob = workflow.slice(workflow.indexOf('\n  publish:'))
    const mac = publishJob.indexOf(
      'verify-release-assets.sh "${{ needs.ci_status.outputs.tag }}" "${{ github.repository }}" mac',
    )
    const win = publishJob.indexOf(
      'verify-release-assets.sh "${{ needs.ci_status.outputs.tag }}" "${{ github.repository }}" win',
    )
    const visible = publishJob.indexOf('gh release edit "$TAG" --repo "$REPO" --draft=false --latest')
    expect(mac).toBeGreaterThan(-1)
    expect(win).toBeGreaterThan(-1)
    expect(visible).toBeGreaterThan(Math.max(mac, win))
    expect(workflow).not.toContain('verify_windows:')
  })

  // On the merge, not after CI concludes: packaging and CI overlap, which is
  // what #565 bought. `publish` still needs the CI pass either way.
  it('plans a release on every push to main, and packages beside CI', () => {
    const workflow = readFileSync(resolve('.github/workflows/release.yml'), 'utf8')
    expect(workflow).toMatch(/push:\n    branches: \[main\]/)
    expect(workflow).not.toContain('workflow_run:\n')
    // Pushes only: a dispatch runs on main too, and the automatic plan would
    // take a requested minor or major version back down to a patch.
    expect(workflow).toContain("if: github.event_name == 'push' && github.ref == 'refs/heads/main'")
    expect(workflow).toContain('RELEASE_SHA: ${{ github.sha }}')
    // A merge to main is a push too, so the tag-named version step cannot be
    // keyed on the event: `npm version main` would fail the build.
    const build = readFileSync(resolve('.github/workflows/release-build.yml'), 'utf8')
    expect(build).toMatch(/Set the version from the tag\n        if: github\.ref_type == 'tag'/)
    // A tag push brings its own tag, and may land on a commit no CI run saw.
    expect(workflow).toContain("WAIT_FOR_CI: ${{ github.event_name == 'push' && github.ref == 'refs/heads/main' }}")
    expect(workflow).toContain("if: github.ref_type != 'tag'")
  })

  // One release at a time is also how merges coalesce: GitHub cancels the run
  // that was already pending, so the middle of three merges is skipped and
  // packaging is never cancelled midway.
  it('runs one desktop release at a time and never cancels one midway', () => {
    const workflow = readFileSync(resolve('.github/workflows/release.yml'), 'utf8')
    expect(workflow).toMatch(/concurrency:\n  group: release-desktop\n  cancel-in-progress: false/)
  })

  it('skips a release when nothing merged can change the packaged app', () => {
    const workflow = readFileSync(resolve('.github/workflows/release.yml'), 'utf8')
    expect(workflow).toContain("release: ${{ steps.auto.outputs.release != 'false' }}")
    for (const name of ['gate:', 'ci_wait:', 'prepare_release:']) {
      const job = workflow.slice(workflow.indexOf(`\n  ${name}`), workflow.indexOf(`\n  ${name}`) + 900)
      expect(job).toContain("needs.ci_status.outputs.release == 'true'")
    }
  })

  // The builds start while main CI is still running, so the tag - the only
  // part of a dispatch that outlives a failed release - is created last of
  // all, after the CI proof and after the macOS assets verify.
  it('creates the tag in the publish job and nowhere earlier', () => {
    const workflow = readFileSync(resolve('.github/workflows/release.yml'), 'utf8')
    const publishJob = workflow.slice(workflow.indexOf('\n  publish:'))
    const create = 'gh api "repos/$GITHUB_REPOSITORY/git/refs" -f "ref=refs/tags/$TAG" -f "sha=$SHA"'

    expect(workflow.split(create)).toHaveLength(2)
    expect(publishJob).toContain(create)
    // After the asset check, so a failed verification leaves no tag either.
    expect(publishJob.indexOf(create)).toBeGreaterThan(publishJob.indexOf('verify-release-assets.sh'))
    expect(publishJob.indexOf(create)).toBeLessThan(
      publishJob.indexOf('gh release edit "$TAG" --repo "$REPO" --draft=false --latest'),
    )
  })

  it('publishes only with a main CI pass on the same commit, from the gate, the wait or an earlier run', () => {
    const workflow = readFileSync(resolve('.github/workflows/release.yml'), 'utf8')
    const publishJob = workflow.slice(workflow.indexOf('\n  publish:'))
    // event=push: the proof is the full suite main runs on a merge, not a
    // pull request run that scripts/ci-scope.mjs may have narrowed.
    expect(workflow).toContain('actions/workflows/ci.yml/runs?head_sha=$SHA&status=success&event=push')
    // A full second CI suite runs only for a commit no run of ci.yml ever saw.
    expect(workflow).toContain(
      "needs.ci_status.outputs.release == 'true' && needs.ci_status.outputs.green != 'true' && needs.ci_status.outputs.ci_run_id == ''",
    )
    expect(workflow).toContain(
      "needs.ci_status.outputs.release == 'true' && needs.ci_status.outputs.green != 'true' && needs.ci_status.outputs.ci_run_id != ''",
    )
    expect(workflow).toContain("(needs.gate.result == 'success' || needs.gate.result == 'skipped')")
    // Skipped is not passed: with no proof of any kind, publish does not run.
    expect(publishJob).toContain("(needs.ci_status.outputs.green == 'true'")
    expect(publishJob).toContain("|| needs.ci_wait.result == 'success'")
    expect(publishJob).toContain("|| needs.gate.result == 'success')")
  })

  it('never cancels a main CI run, because a release publishes against it', () => {
    const ci = readFileSync(resolve('.github/workflows/ci.yml'), 'utf8')
    expect(ci).toContain("cancel-in-progress: ${{ github.event_name != 'push' }}")
    // Per commit, so a later merge neither cancels this run nor queues behind it.
    expect(ci).toContain(
      "group: ci-${{ github.workflow }}-${{ github.ref }}-${{ github.event_name == 'push' && github.sha || '' }}",
    )
  })

  it('takes the version from the tag, so main needs no version-bump pull request', () => {
    const build = readFileSync(resolve('.github/workflows/release-build.yml'), 'utf8')
    expect(build).toContain('npm version "${GITHUB_REF_NAME#v}" --no-git-tag-version --allow-same-version')
    expect(build.indexOf('npm version')).toBeLessThan(build.indexOf('npm run build:ci'))
  })

  it('removes run-as-node from the Electron smoke-test environment', () => {
    const smokeTest = readFileSync(resolve('scripts/smoke-test.mjs'), 'utf8')
    expect(smokeTest).toContain('delete electronEnv.ELECTRON_RUN_AS_NODE')
    expect(smokeTest).not.toContain("ELECTRON_RUN_AS_NODE: ''")
  })

  it('writes the Darwin 21 kernel floor understood by v0.8.35 electron-updater', async () => {
    const event = {
      file: '/release/Switchboard-0.8.51-arm64-mac.zip',
      updateInfo: { sha512: 'precomputed-by-builder' },
      packager: { platform: { nodeName: 'darwin' } },
    }
    await artifactBuildCompleted(event)
    expect(event.updateInfo).toEqual({ minimumSystemVersion: '21.0.0' })
  })

  it('does not attach the macOS floor to Windows metadata', async () => {
    const event = {
      file: 'C:/release/Switchboard-Setup-0.8.51.exe',
      updateInfo: {},
      packager: { platform: { nodeName: 'win32' } },
    }
    await artifactBuildCompleted(event)
    expect(event.updateInfo).toEqual({})
  })
})
