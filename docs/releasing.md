# Releasing

## Cutting a release

1. Bump the version in all three places so `npm run version:check` passes:
   - `package.json` (`version`)
   - `src-tauri/Cargo.toml` (`[package].version`) — then run
     `cd src-tauri && cargo build` (or `cargo check`) once to refresh
     `Cargo.lock`'s own `wincleaner` package entry, which the check also
     reads.
   - `src-tauri/tauri.conf.json` (`version`)
2. Move the `[Unreleased]` section of `CHANGELOG.md` into a new
   `[x.y.z] - YYYY-MM-DD` section (today's date), and add the compare/tag
   links at the bottom of the file.
3. Run the checks locally before committing: `npm run version:check`,
   `npm test`, `npm run build`, `cd src-tauri && cargo test -- --test-threads=1`,
   `npm run tauri build`, `npm run test:native`. The last command exercises
   real WebView2 IPC against a disposable sandbox, never the user's profile.
4. Commit:
   ```
   git add package.json src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/tauri.conf.json CHANGELOG.md
   git commit -m "chore(release): vx.y.z"
   ```
5. Tag and push:
   ```
   git tag -a vx.y.z -m "vx.y.z"
   git push origin main
   git push origin vx.y.z
   ```

## What the release workflow does

Pushing a tag matching `v*` triggers `.github/workflows/release.yml`. It has
two jobs. `build` runs on `windows-latest` with a read-only token
(`contents: read`, plus `actions: read` for SignPath) and does steps 1 to 5;
`publish` runs on `ubuntu-latest`, builds nothing, and alone holds
`contents: write` (plus `id-token: write` and `attestations: write` for the
provenance attestation) for steps 6 and 7. Checkouts keep no credentials
(`persist-credentials: false`), and no npm or Rust cache is restored: a cache
written by another run must not be able to change what gets signed.

1. Checks out the exact tagged commit with its full history, verifies `HEAD`
   against `GITHUB_SHA`, compares the tag to the package version, refuses a
   tagged commit that `origin/main` does not contain, and refuses an already
   published release. Runs for the same tag are serialized. A failed draft can
   be retried; a public release must be replaced by a new version, not modified
   by a rerun.
2. Validates the SignPath configuration before building: zero secrets explicitly
   selects unsigned distribution, all four selects signing, and a partial
   configuration fails with the missing secret names (never their values).
3. Installs Rust and Node, runs `npm ci`, checks version consistency across the
   four version files, regenerates What's new, and runs the full frontend and
   Rust suites (single-threaded), Clippy, `cargo fmt --check`, the Tauri
   production build and native WebView2 sandbox smoke. These checks run on the
   tagged commit even if main previously passed CI.
4. Requires nonempty MSI, NSIS and portable executable outputs from that build.
   The portable binary is renamed to **`WinCleaner_<version>_x64-portable.exe`**.
   A `portable.txt` next to it moves the stores beside the executable
   (`src-tauri/src/paths.rs`). It is not submitted to SignPath and stays unsigned.
5. When signing is configured, submits both installers to SignPath, waits for
   completion, requires exactly those two installers in the result (including
   nested artifact directories), then verifies each Authenticode signature is
   valid and trusted by Windows. Missing or unsigned results fail the run.
6. Generates `SHA256SUMS.txt` for the final binaries and hands the three
   binaries and that manifest to `publish` as a workflow artifact. `publish`
   checks the set and the manifest again, records a build provenance
   attestation for the three binaries (`actions/attest-build-provenance`;
   `gh attestation verify <file> --repo CaseReed/wincleaner` checks one), then
   creates or resumes a **draft** release and uploads them. It finds the draft
   through the release listing, which shows drafts to a token with write
   access (`releases/tags/<tag>` only returns published releases). The listing
   lags a few seconds behind a create, so a draft that should exist is looked
   up again for about 30 seconds before the run gives up. It downloads
   every asset to a fresh directory and compares the exact asset set, nonempty
   contents and SHA-256 hashes against the handed-over files. Extra, missing or
   altered assets keep the release unpublished.
7. Rechecks the draft and publishes it as the final mutation. Tags containing a
   hyphen are prereleases and do not replace the latest stable release.

`scripts/release-assets.mjs` owns the guards and asset verification; its fixture
tests run with `npm test`. External actions in CI and release are pinned to full
commit SHAs verified against their official repositories. Update those pins
deliberately after reviewing the upstream change; the comments retain the
corresponding major version or stable channel. GitHub-hosted Windows, Node 24
and Rust stable remain moving toolchain selections.

## Where the release notes come from

The GitHub Release body is generated by `scripts/release-notes.mjs`: the raw
markdown `## [x.y.z]` section of `CHANGELOG.md` for the tagged version (as
written, unlike the plain-text conversion `extract-whats-new.mjs` embeds in
the app), followed by the unsigned-installers note and a link to the full
changelog. The publication helper writes `release-notes.md` and passes it through
`gh --notes-file`, preserving real Markdown newlines. After successful signing
and signature verification, it substitutes "Installers signed via SignPath
Foundation; the portable executable is unsigned." The changelog section stays
untouched. Notes are prepared while the release is still a draft.

## Where the artifacts land

- Locally: `src-tauri/target/release/bundle/msi/*.msi` and
  `src-tauri/target/release/bundle/nsis/*-setup.exe`.
- Portable, locally: `src-tauri/target/release/wincleaner.exe` (the bare exe,
  built by `cargo build --release` as well as by `npm run tauri build`).
- On CI: attached to the GitHub Release at
  `https://github.com/CaseReed/wincleaner/releases/tag/vx.y.z`, as
  `WinCleaner_x.y.z_x64_en-US.msi`, `WinCleaner_x.y.z_x64-setup.exe` and
  `WinCleaner_x.y.z_x64-portable.exe`, plus `SHA256SUMS.txt` covering those three
  final binaries. Checksums detect corrupt or changed downloads; they are not a
  substitute for Authenticode publisher verification.

## Signing note

Installers are unsigned until the SignPath OSS programme secrets are
configured. See `docs/code-signing.md` for the sign-up procedure and the
exact secret names. Until then, Smart App Control blocks execution and
SmartScreen warns on first run.

## Updating Tauri

`@tauri-apps/api` and `@tauri-apps/cli` (npm) and the `tauri` and
`tauri-build` crates must share the same minor version: the Tauri CLI refuses
to build when the API package and the crate disagree. Dependabot only proposes
their patch updates (`.github/dependabot.yml`). Move all four to the latest
2.x together, in one change:

```
npm install @tauri-apps/api@^2 @tauri-apps/cli@^2
cd src-tauri && cargo update -p tauri -p tauri-build
```

`npm run tauri info` must then report the same minor for the `tauri` crate and
`@tauri-apps/api`. Run the checks of step 3 above, `npm run test:native`
included, before committing.

## Yanking a bad release

1. Delete the GitHub Release: `gh release delete vx.y.z --yes` (add
   `--cleanup-tag` to also delete the remote tag in one step, or do it
   separately as below).
2. Delete the tag:
   ```
   git tag -d vx.y.z
   git push origin :refs/tags/vx.y.z
   ```
3. Fix the issue, bump to a new patch version (never reuse a version number),
   and cut a fresh release following the steps above.
