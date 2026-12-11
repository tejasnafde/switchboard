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
    expect(workflow).toContain('needs: [ci_status, prepare_release, build_server]')
    expect(publishJob).toContain('needs: [ci_status, gate, ci_wait, build_server, build_mac, build_win]')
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

  // Each desktop package carries the SHA256SUMS of the server archives built
  // in the same run, so the archives build first, on one Linux runner, and a
  // release is never visible without both archives and a sums file listing them.
  it('builds the Linux and Windows server archives before the desktop packages and verifies them before publishing', () => {
    const workflow = readFileSync(resolve('.github/workflows/release.yml'), 'utf8')
    const build = readFileSync(resolve('.github/workflows/release-build.yml'), 'utf8')
    const serverJob = workflow.slice(workflow.indexOf('\n  build_server:'), workflow.indexOf('\n  build_mac:'))
    expect(serverJob).toContain('runs-on: ubuntu-latest')
    expect(serverJob).toContain('--arch x64')
    expect(serverJob).toContain('--arch arm64')
    expect(serverJob).toContain('--os win32 --arch x64')
    expect(serverJob).toContain('smoke-server-archive.sh')
    expect(serverJob).toContain('name: server-archive-sums')
    expect(build).toContain('name: server-archive-sums')
    expect(build.indexOf('path: resources/server-archive')).toBeLessThan(build.indexOf('npx electron-builder'))
    const publishJob = workflow.slice(workflow.indexOf('\n  publish:'))
    const server = publishJob.indexOf(
      'verify-release-assets.sh "${{ needs.ci_status.outputs.tag }}" "${{ github.repository }}" server',
    )
    expect(server).toBeGreaterThan(-1)
    expect(server).toBeLessThan(publishJob.indexOf('gh release edit "$TAG" --repo "$REPO" --draft=false --latest'))
  })

  // Publish requires the Windows archive, so CI builds it before a release can
  // need it: on a change that can break it, and always in the release gate,
  // where windows-latest also runs it (only there, to keep Windows minutes down).
  it('builds the Windows server archive in CI and smokes it on Windows in the release gate', () => {
    const ci = readFileSync(resolve('.github/workflows/ci.yml'), 'utf8')
    const build = ci.slice(ci.indexOf('\n  server-archive-win:'), ci.indexOf('\n  server-archive-win-smoke:'))
    expect(build).toContain("needs.scope.outputs.server_archive != 'false'")
    expect(build).toContain('runs-on: ubuntu-latest')
    expect(build).toContain('--os win32 --arch x64')
    const smoke = ci.slice(ci.indexOf('\n  server-archive-win-smoke:'))
    expect(smoke).toContain('runs-on: windows-latest')
    expect(smoke).toContain("inputs.platforms != '' || github.event_name == 'workflow_dispatch'")
    expect(smoke).toContain('scripts/smoke-server-archive.ps1')
    // Every fallback that runs everything also builds the archive.
    expect(ci).not.toContain("printf 'code=true\\nvisual=true\\n'")
  })

  // A release is a deliberate act: main push CI runs Linux only, so packaging
  // on every merge would also pay for Windows and macOS tests on every merge.
  it('releases only on a manual dispatch or a v* tag push, never on push to main', () => {
    const workflow = readFileSync(resolve('.github/workflows/release.yml'), 'utf8')
    const on = workflow.slice(workflow.indexOf('\non:\n'), workflow.indexOf('\nconcurrency:'))
    expect(on).toMatch(/push:\n    tags:\n      - 'v\*'/)
    expect(on).toContain('workflow_dispatch:')
    expect(on).not.toContain('branches:')
    expect(workflow).not.toContain('workflow_run:\n')
    expect(workflow).not.toContain('steps.auto')
    expect(workflow).not.toContain('WAIT_FOR_CI')
    // Only a dispatch plans a version; a tag push brings its own tag.
    expect(workflow).toContain("if: github.event_name == 'workflow_dispatch'")
    expect(workflow).toContain('tag: ${{ steps.plan.outputs.tag || github.ref_name }}')
    // A real dispatch release needs the reviewed SHA; dry runs are the default.
    expect(workflow).toMatch(/dry_run:\n(?:.*\n){1,3}?        default: true/)
    expect(workflow).toContain("publish: ${{ github.event_name != 'workflow_dispatch' || !inputs.dry_run }}")
    // The tag-named version step stays keyed on the ref type, not the event.
    const build = readFileSync(resolve('.github/workflows/release-build.yml'), 'utf8')
    expect(build).toMatch(/Set the version from the tag\n        if: github\.ref_type == 'tag'/)
    // A tag push may land on a commit no CI run saw, and creates no tag itself.
    expect(workflow).toContain("if: github.ref_type != 'tag'")
  })

  // One release at a time, and packaging is never cancelled midway.
  it('runs one desktop release at a time and never cancels one midway', () => {
    const workflow = readFileSync(resolve('.github/workflows/release.yml'), 'utf8')
    expect(workflow).toMatch(/concurrency:\n  group: release-desktop\n  cancel-in-progress: false/)
  })

  // Main push CI is Linux only, so the release itself must run the Windows and
  // macOS tests, on the exact commit it packages, and never skip them.
  it('always runs the Windows and macOS test gate on the exact release SHA', () => {
    const workflow = readFileSync(resolve('.github/workflows/release.yml'), 'utf8')
    const gate = workflow.slice(workflow.indexOf('\n  gate:'), workflow.indexOf('\n  ci_wait:'))
    expect(gate).toContain('needs: ci_status')
    expect(gate).not.toContain('if:')
    expect(gate).toContain('uses: ./.github/workflows/ci.yml')
    expect(gate).toContain('ref: ${{ needs.ci_status.outputs.sha }}')
    // Linux too when no push CI ever ran on the commit (a tag on an untested commit).
    expect(gate).toContain(
      "platforms: ${{ (needs.ci_status.outputs.green == 'true' || needs.ci_status.outputs.ci_run_id != '') && 'release-os' || 'all' }}",
    )
    const ci = readFileSync(resolve('.github/workflows/ci.yml'), 'utf8')
    expect(ci).toMatch(/workflow_call:\n    inputs:\n      ref:/)
    expect(ci).toMatch(/      platforms:\n(?:.*\n){1,4}?        default: all/)
    // Packaging starts only after the gate has passed.
    const prepare = workflow.slice(workflow.indexOf('\n  prepare_release:'), workflow.indexOf('\n  build_mac:'))
    expect(prepare).toContain('needs: [ci_status, gate, ci_wait]')
    expect(prepare).toContain("&& needs.gate.result == 'success'")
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

  it('publishes only with the gate and a Linux main CI pass on the same commit', () => {
    const workflow = readFileSync(resolve('.github/workflows/release.yml'), 'utf8')
    const publishJob = workflow.slice(workflow.indexOf('\n  publish:'))
    // event=push: the proof is the suite main runs on a merge, not a pull
    // request run that scripts/ci-scope.mjs may have narrowed.
    expect(workflow).toContain('actions/workflows/ci.yml/runs?head_sha=$SHA&status=success&event=push')
    // The wait runs only when the commit's push CI is still going.
    expect(workflow).toContain("if: needs.ci_status.outputs.green != 'true' && needs.ci_status.outputs.ci_run_id != ''")
    // Skipped is not passed: the gate must succeed, never merely be skipped.
    expect(publishJob).toContain("&& needs.gate.result == 'success'")
    expect(workflow).not.toContain("needs.gate.result == 'skipped'")
    // Linux proof: green from the start, the wait finishing, or (no push CI
    // ever ran) the gate itself running every platform.
    expect(publishJob).toContain("(needs.ci_status.outputs.green == 'true'")
    expect(publishJob).toContain("|| needs.ci_wait.result == 'success'")
    expect(publishJob).toContain("|| needs.ci_status.outputs.ci_run_id == '')")
    expect(publishJob).toContain("&& needs.build_mac.result == 'success'")
    expect(publishJob).toContain("&& needs.build_win.result == 'success'")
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
