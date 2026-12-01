# Supply chain and leak protection

How this repository keeps a bad dependency, a bad action or a leaked term out
of the build. To report a vulnerability in Switchboard itself, see
`SECURITY.md`.

## The layers

| Layer | Where | What it stops |
| --- | --- | --- |
| Install scripts off | `.npmrc`, `apps/mobile/.npmrc`, `scripts/install-native.mjs` | A dependency that runs code when it is installed |
| Dependabot cooldown | `.github/dependabot.yml` | Taking a release in the first days after it is published, when most hijacked versions are found and pulled |
| Actions pinned to commit SHAs | every workflow | A moved or hijacked action tag |
| Least-privilege tokens | `permissions:` in every workflow, the `release` environment | A compromised step that writes to the repository or reads signing keys |
| Dependency scan | `.github/workflows/dependency-scan.yml` | A known malicious package, or a package with a bad registry signature |
| Leak guard and gitleaks | `.github/workflows/secret-scan.yml` | A blocked term, a wrong commit identity, or a credential in a pull request |
| Local git-guard | `~/.config/git-guard` (outside the repo) | The same terms and identities, before a commit or push leaves the machine |

### Install scripts

`ignore-scripts=true` means `npm ci` runs no package's `preinstall`,
`install` or `postinstall`, and no `prepare` or `pre`/`post` hook. After an
install, run:

```sh
npm ci
npm run setup
```

`npm run setup` runs `scripts/install-native.mjs` (the allowlisted install
scripts, the Electron binary download, the git hook), then `npm run rebuild`.
CI runs `node scripts/install-native.mjs` after `npm ci --ignore-scripts`.

The allowlist (`RUN` in the script):

- `node-pty`: picks its prebuilt binary or compiles one (Linux has no
  prebuild), and on Windows puts `conpty.dll` next to it.
- `esbuild`: checks its platform binary.
- Electron: `node_modules/electron/install.js` downloads the binary and checks
  it against the checksums the package ships. Electron 43 has no postinstall.

Reviewed and not run (`SKIP`): `better-sqlite3` (ships N-API prebuilds),
`fsevents` (ships its binary), `electron-winstaller` (Squirrel only, we package
NSIS). electron-builder compiles `node-pty` and `better-sqlite3` for Electron
with `@electron/rebuild`, which does not use npm scripts, so packaging is not
affected. `apps/mobile` needs no install script.

A new dependency with an install script fails `tests/unit/install-native.test.ts`
(and `install-native.mjs`) until it is added to `RUN` or `SKIP` with a reason.

Because pre and post hooks do not run, `npm run build` chains typecheck, tests,
build and the smoke test itself. Do not add a `pre*` or `post*` script.

### Dependabot

npm and gradle get security updates only (`open-pull-requests-limit: 0`).
GitHub Actions get version updates, so the SHA pins move. Every ecosystem waits
5 days before it proposes a release, 14 for a major version. Security updates
do not wait.

### Pinned actions

Every `uses:` names a full commit SHA with the release as a comment:

```yaml
- uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
```

Dependabot updates the SHA and the comment together. To add an action, resolve
the tag to its commit (`gh api repos/<owner>/<repo>/commits/<tag> --jq .sha`)
and pin that.

### Permissions and the release environment

Every workflow starts with `permissions: contents: read`. A job that writes
(creates the Release, uploads to it, publishes the APK) asks for
`contents: write` itself. No workflow uses `pull_request_target`.

Store and signing secrets belong in the `release` environment
(Settings > Environments > release), not in repository secrets. Only the jobs
below name that environment, so no other job can read them:

| Workflow | Job | Secrets |
| --- | --- | --- |
| `release.yml` | `prepare_release` | `MAC_CSC_LINK`, `WIN_CSC_LINK` (only whether they are set) |
| `release-build.yml` | `build` | `MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD`, `APPLE_TEAM_ID`, `APPLE_API_KEY_P8`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD` |
| `mobile-release.yml` | `release` | `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`, `PLAY_SERVICE_ACCOUNT_JSON` |
| `android-release.yml` | `plan`, `bump` | `RELEASE_PR_TOKEN`, `PLAY_SERVICE_ACCOUNT_JSON` |
| `android-promote.yml` | `promote` | `PLAY_SERVICE_ACCOUNT_JSON` |
| `ios-testflight.yml` | `build` | `EXPO_TOKEN`, `APPLE_API_KEY_P8`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, `APPLE_TEAM_ID` |
| `mobile-ota.yml` | `update` | `EXPO_TOKEN` |

Every other job uses only the automatic `GITHUB_TOKEN`. The one repository
secret outside the environment is `LEAK_GUARD_PATTERNS` (below), which pull
request jobs need.

To move a secret: add it to the `release` environment with the same name, then
delete the repository secret. Until the repository copy is deleted, both work,
so the move breaks nothing. Set the environment's deployment branches to
`main` and tags `v*`. GitHub then refuses to start a job that names the
environment from any other ref: a release, dry run included, has to be
dispatched from `main`, and the release jobs fail on a branch dispatch.

### Dependency scan

On a pull request that changes a `package.json`, a lockfile or an `.npmrc`:

- **OSV-Scanner** reads both lockfiles. A package listed in the OpenSSF
  malicious-packages feed (an OSV id starting `MAL-`) fails the check. Other
  advisories are listed in the job summary and do not fail it yet. On
  2026-11-23, `npm audit` reported 18 advisories in the root lockfile (1 high:
  `effect`) and 12 in `apps/mobile` (3 high: `@expo/cli`, `image-size`, `zod`),
  all through existing dependencies; none is malicious.
- **`npm audit signatures`** fails when an installed package has an invalid
  registry signature or provenance attestation. All packages verified on
  2026-11-23.

Both jobs run on every pull request and skip their steps when nothing relevant
changed, so `OSV-Scanner` and `npm audit signatures` can be required checks.

### Leak guard and gitleaks

`Leak guard` (`scripts/leak-guard.sh`) checks a pull request's added lines,
added file paths, commit messages and commit names against the patterns in the
`LEAK_GUARD_PATTERNS` secret, and every author and committer email against the
allowed list in the script (the owner, Dependabot, GitHub's web
flow and the `github-actions[bot]` that commits Android version bumps). It prints only the file, the line and the pattern's
number, never the pattern or the matched text. When the secret is missing, it
fails and says so. `gitleaks` scans the same commits for credentials
(`.gitleaks.toml`). Both job names are stable, so both can be required checks.

`LEAK_GUARD_PATTERNS` format: one extended regular expression per line, matched
case-insensitively (`grep -i -E`). Blank lines and lines starting with `#` are
skipped and do not count for the pattern number.

Pull requests from Dependabot read Dependabot secrets, not Actions secrets, so
set it in both places. A pull request from a fork gets no secrets and fails
this check.

## Add a blocked term

The term must never be written into this repository. Add it in two places,
both outside it:

1. The CI list: edit your local copy of the patterns, then
   ```sh
   gh secret set LEAK_GUARD_PATTERNS < patterns.txt
   gh secret set LEAK_GUARD_PATTERNS --app dependabot < patterns.txt
   ```
   A secret cannot be read back, so keep the file somewhere private.
2. The local hook: add a line to `~/.config/git-guard/blocklist`.

## A dependency is compromised

1. **Freeze.** Set `open-pull-requests-limit: 0` for the ecosystem (Actions
   too) and close open Dependabot pull requests that touch the package.
2. **Pin.** Add an `overrides` entry (npm) or a version constraint to the last
   known-good version, regenerate the lockfile, and check the `resolved` and
   `integrity` lines of that package. Add the bad version to the Dependabot
   `ignore` list.
3. **Find out whether it ran.** Install scripts are off, but the package's
   code still runs in tests, builds and the app. Check which CI runs and
   releases installed the bad version (the lockfile history and the run logs).
4. **Rotate.** If a run that could read secrets installed it, rotate every
   secret that run could read (the table above for a release job, the
   `GITHUB_TOKEN` expires on its own). If a developer machine installed it,
   treat that machine's tokens as exposed.
5. **Release.** Ship a release built from the pinned lockfile, so installed
   apps update off the bad version.
