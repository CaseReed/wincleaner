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
5. Once that commit is on main, start the release in one of two ways:
   - **Request it**, with no tag to push. This is how an agent releases (see
     "Release requests" below). Pass the version and the full SHA of the
     commit to release, normally main's head right after the release commit
     lands:
     ```
     gh api repos/CaseReed/wincleaner/dispatches -f event_type=release -f "client_payload[version]=x.y.z" -f "client_payload[sha]=$(gh api repos/CaseReed/wincleaner/commits/main --jq .sha)"
     ```
     The **Release request** workflow in the Actions tab takes the same two
     values.
   - **Tag and push** it yourself:
     ```
     git tag -a vx.y.z -m "vx.y.z"
     git push origin main
     git push origin vx.y.z
     ```

## Release requests

`.github/workflows/release-request.yml` publishes a release without anyone
pushing a tag. It exists because agent sessions cannot push tags: the cloud
proxy and local auto mode both refuse it, and their GitHub token has no
`actions: write`, so it cannot start a `workflow_dispatch` either. A
`repository_dispatch` event needs only `contents: write`, the same access a tag
push needs, so the request adds no new way in.

GitHub runs it from main only, and the workflow refuses to run from any other
branch when started from the Actions tab. Its `tag` job holds `contents:
write` and nothing else, checks out main without credentials, and runs
`node scripts/release-assets.mjs tag`, which refuses:

- a version that is not `x.y.z` or `x.y.z-pre`, or a SHA that is not 40
  lowercase hex characters;
- a commit `origin/main` does not contain;
- a commit whose `package.json` carries another version (read with `git show`:
  nothing from the requested commit runs with the write token);
- a tag of that version that already points to another commit.

It then creates the annotated tag `vx.y.z` on that commit through the API and
calls `release.yml` on the tag and commit, passing only the six secrets the
release reads. A tag created by `GITHUB_TOKEN` triggers no workflow, so nothing
else starts. If the tag already points to that commit, the request resumes:
send the same request again to retry a failed release, since an agent cannot
re-run jobs either. The release itself still refuses a published release, so a
retry can only finish a failed draft.

Request main's head where you can: GitHub may refuse a tag created by
`GITHUB_TOKEN` on an older commit whose workflow files differ from main's, as
that token cannot change workflows. The run then fails before any build; push
the tag by hand or release a newer commit.

Follow a request with
`gh api "repos/CaseReed/wincleaner/actions/runs?event=repository_dispatch&per_page=1"`
(the Release request run, which shows the release jobs too).

An agent sends a request only when the owner has asked for that release in
the conversation; it never pushes a tag.

## What the release workflow does

Pushing a tag matching `v*` triggers `.github/workflows/release.yml`; a release
request calls the same workflow with the tag and commit as inputs. It has
three jobs. `build` runs on `windows-latest` with a read-only token
(`contents: read`, plus `actions: read` for SignPath) and does steps 1 to 5;
`updater` signs the in-app update (see "In-app update signing" below);
`publish` runs on `ubuntu-latest`, builds nothing, and alone holds
`contents: write` (plus `id-token: write` and `attestations: write` for the
provenance attestation) for steps 6 and 7. Checkouts keep no credentials
(`persist-credentials: false`), and no npm or Rust cache is restored: a cache
written by another run must not be able to change what gets signed.

1. Checks out the exact tagged commit with its full history and tags,
   verifies `HEAD` against the commit to release and that the tag points to it,
   compares the tag to the package version, refuses a tagged commit that
   `origin/main` does not contain, and refuses an already published release.
   Runs for the same tag are serialized, whether pushed or requested. A failed
   draft can be retried; a public release must be replaced by a new version,
   not modified by a rerun.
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

## In-app update signing

The application installs updates only after verifying them with the minisign
public key in `src-tauri/tauri.conf.json` (`plugins.updater.pubkey`, key ID
`88B8D8985BB385F9`). The matching private key and its password are the
repository secrets `TAURI_SIGNING_PRIVATE_KEY` and
`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`; the owner keeps the key file and password
offline as well. **Losing either means no installed copy can ever be updated
again**, since the public key is compiled into every binary. A replacement key
only reaches users through a manual reinstall.

The `updater` job runs on `ubuntu-latest` with a read-only token, after
`build`:

1. Without `TAURI_SIGNING_PRIVATE_KEY`, it warns and stops: the release ships
   without in-app update files, as before, and installed copies keep pointing
   to the release page. A password without its key, or a key while
   `tauri.conf.json` has no public key, fails the run.
2. Installs the Tauri CLI with `npm ci --ignore-scripts` (no dependency runs
   code at install; the key never reaches the build job, which runs every
   install script), downloads the final binaries and checks them against
   `SHA256SUMS.txt`.
3. Signs both installers with `tauri signer sign --app-version <version>`,
   after Authenticode signing, so the signature covers the published bytes and
   is bound to the version. Writes `latest.json` (version, CHANGELOG section,
   date, and one `windows-x86_64-nsis` and one `windows-x86_64-msi` entry
   pointing at this release's own download URLs), then verifies each signature
   against the committed public key with an independent implementation
   (`verifyMinisign`), so a secret that does not match the key fails here, not
   on users' machines.
4. Hands `*.sig` and `latest.json` to `publish`, which verifies them again,
   uploads them with the binaries, and checks them after download like every
   other asset. `latest.json` is served at
   `releases/latest/download/latest.json` only once the release is published
   and marked latest; prereleases never reach it.

To rotate the key: generate a new pair (`npx tauri signer generate -w
"$env:USERPROFILE\.tauri\wincleaner.key"`), replace the public key in
`tauri.conf.json` and both secrets, and say in the release notes that copies
older than that release must be updated by hand once.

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
  substitute for Authenticode publisher verification. When the updater key is
  configured, also `WinCleaner_x.y.z_x64-setup.exe.sig`,
  `WinCleaner_x.y.z_x64_en-US.msi.sig` and `latest.json`.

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
`@tauri-apps/api`. `tauri-plugin-updater` follows the same 2.x line; read its
changelog for any change to `latest.json`, the signature format or the
Windows installer arguments before moving it. Run the checks of step 3 above, `npm run test:native`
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
