# Roadmap

Written after v0.7.0 (2026-09-12). The direction for the next versions is to
widen what the application is useful for while staying inside its invariants
(see [engineering invariants](engineering.md)): no elevation, no registry
cleaner, no Tauri command that takes a path, declarative rules, confirmation
before every Clean, and never an automatic update install.

Each version below is a goal, not a promise of a date. Items move between
versions when a measurement or a user report says they should.

## Product audit follow-through (2026-10-01)

The owner requested implementation of the whole audit. This checklist tracks
the scope; completion requires behavior tests and the applicable checks in
AGENTS.md, not just the presence of a UI control.

- [x] Invalidate cleanup previews after exclusion edits across screens.
- [x] Count shared community-rule files once in selection and CLI totals.
- [x] Separate permanently removed bytes from bytes sent to the Recycle Bin.
- [x] Report completed rules accurately during long cleanups.
- [x] Gate releases on tagged-commit tests, artifact checks and applicable signing;
      publish the draft only when all required stages succeed.
- [x] Paginate path lists and fetch their details on demand with stable handles.
- [x] Split cleanup UI and backend command responsibilities into focused modules.
- [x] Add automated native smoke coverage on a disposable sandbox; pin external
      GitHub Actions to verified commit SHAs.
- [x] Support cooperative cancellation and truthful partial cleanup reports.
- [x] Save named rule selections and reconcile them against the current catalogue.
- [x] Protect a scanned file or folder across all cleaning rules.
- [x] Explore a selected folder's own largest files and subfolders.
- [x] Keep bounded local cleanup history with duration, results and anonymized export.
- [x] Preserve recent temporary files using an explicit retention window, including
      the deletion-time check and representative safety fixtures.

Code signing remains a release gate. In-app updates never install on their own,
and are verified with the project's own update key (see
`docs/design-updater.md`, phase 3).

Verification completed locally on 2026-10-02:

- Frontend: 376 tests in the full suite, followed by two passing regressions
  for interrupted sandbox verdicts; production TypeScript/Vite build passed.
- Rust: 302 unit tests and all seven safety-harness scenarios passed, running
  single-threaded; Clippy passed with warnings denied.
- Native WebView2 [smoke test](native-smoke.md): real IPC, six synthetic junk
  files removed, all 54 preserved-data sentinels intact, junctions refused and
  disposable sandbox removed. The native React window also passed sandbox
  analysis and the cleanup confirmation/Escape check.
- Release helpers: 17 fixture tests and workflow validation passed; local MSI
  and NSIS packaging succeeded. Staging the three actual binaries and verifying
  their SHA-256 manifest also passed. Version consistency and whitespace checks
  passed.

No real-profile cleanup, actual Recycle Bin deletion, installer execution or
remote release/signing run was performed. The remaining opt-in manual scenarios
are documented in [manual verification](manual-verification.md).

## v0.8.0 — Fine control over what leaves

- **Exclusions picked from the listed paths.** In "Show the paths", a
  "Never touch this" action on a file or a folder. The back end receives an
  index into the last scan result, never a typed path; it derives a pattern
  relative to the rule's root and persists it in
  `%APPDATA%\WinCleaner\exclusions.toml`. Settings lists the exclusions and
  lets the user drop one. A free-form glob editor was rejected: it would
  break the "no command takes a path" invariant.
- **Copyable cleanup report** (clipboard, text and JSON): rules, files, bytes,
  skipped entries, deletion mode. No file is written, so no save dialog and
  no path crosses the IPC boundary.
- **French labels for the native rules** through optional `label_fr` and
  `description_fr` fields in `rules.toml`. Winapp2 rules stay English.

## v0.9.0 — See where the space goes (read-only)

- **Largest files in the profile**: the 100 largest files under Downloads,
  Desktop, Documents, Videos and Pictures, with "Reveal in Explorer". No
  deletion from this screen: this is user data, and the gesture stays with
  the user in Explorer.
- **Space by folder**: the 20 largest folders of the profile as horizontal
  bars, no treemap.
- Both reuse the existing walk (walkdir, containment, `GetLongPathNameW`) and
  are measured with `scan_bench` so the time budget holds.

## v0.10.0 — Portable and scriptable

- **Portable build**: a single executable among the release assets, with the
  configuration read next to the executable when present, otherwise from
  `%APPDATA%`.
- **Read-only command line**: `wincleaner --analyze --json` for scripts and
  support tickets. No `--clean`: confirmation before cleaning stays an
  invariant.

## Every version

- Refresh the embedded Winapp2 catalogue (`scripts/update-winapp2.mjs`),
  replay `scan_bench`, and extend the safety harness for every new native
  rule.
- **Code signing**: SignPath declined; once another certificate is in place,
  verify a signed release. That is the gate to 1.0. Updater phase 3 (download
  and install after an explicit confirmation, minisign-verified) shipped
  ahead of it by the owner's decision of 2026-12-04; see
  `docs/design-updater.md`.

## Deliberately not planned

- **Elevation on demand.** System targets (Windows Update cache, Prefetch,
  the machine-wide WER store) free a few gigabytes once, against an elevated
  helper to secure and sign. The gain-to-risk ratio is poor while the
  installers are unsigned. To be reconsidered after 1.0.
- **Scheduled or unattended cleaning.** It would need to bypass the
  confirmation before Clean.
- **Registry cleaner and application uninstaller.** Out of scope by design.
