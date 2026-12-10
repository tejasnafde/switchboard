# Server archive checksums

The release pipeline (`build_server` in `.github/workflows/release.yml`) writes
`SHA256SUMS` here before it packages the desktop app, and electron-builder
copies it to `<resources>/server-archive/SHA256SUMS`. The desktop then trusts
only the Linux server archives built in the same release run when it installs
or updates a remote server (`src/main/machines/server-archive-source.ts`).

The file is not committed. A build without it fetches the release's own
`SHA256SUMS` over HTTPS instead.
