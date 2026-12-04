# Engineering invariants

These implementation constraints are shared by all coding agents and contributors.
Use [AGENTS.md](../AGENTS.md) for task-scoped verification and read the sections
relevant to the code being changed. Code paths below are relative to the
repository root.

## IPC and per-user stores

- No Tauri command accepts an arbitrary filesystem path. Cleanup uses rule ids,
  a mode and the current `scan_id`; `add_exclusion` uses that generation, a rule
  id and an index into `analysis::LastPaths`. A new scan replaces the snapshot.
  Exclusion edits, cleanup and sandbox transitions invalidate its revision;
  stale handles fail closed. Clean still re-scans before deleting.
- Scan IPC returns summaries with empty `paths`; `scan_paths` fetches at most
  100 rows with their original indices. `scan_selection` computes a union of
  paths for the exact selected rules, using captured per-file sizes. Shared
  files are counted once, including CLI totals and live scan progress. Gauge
  attribution assigns each shared file to the first selected matching rule;
  individual rule measurements can overlap and are not additive.
- A user exclusion is stored as a **variable pattern**, never an absolute path
  (`src-tauri/src/exclusions.rs`): the longest resolved prefix among `%TEMP%`,
  `%LOCALAPPDATA%`, `%APPDATA%`, `%USERPROFILE%` is folded back into the
  variable (ASCII-case-insensitive, on the long-path form the scanner uses), a
  file becoming `%VAR%\rel\file.ext` and a folder `%VAR%\rel\dir\**`.
  `%TEMP%` is not a candidate when it lies under `%LOCALAPPDATA%`: a Remote
  Desktop session has its own `…\Temp\2`, so a `%TEMP%` pattern would name
  another file from another session, while `%LOCALAPPDATA%\Temp\…` names the
  same one from all of them. The
  relative part goes through `globset::escape` segment by segment, exactly as a
  variable's value does in `expand_env_with`, so a file named `report[1].txt`
  matches itself and not a character class. A path under none of the four is
  refused, so the stored file carries no account name and survives a moved
  profile.
- Exclusions are **merged into the rule's own `exclude` list** before the scan
  AND before the clean (`exclusions::apply`), so they go through
  `resolved_excludes_with` like any `rules.toml` exclude and an invalid stored
  pattern is refused like a bad rule. Merging at clean time is what makes an
  exclusion added after the last Analyze effective: `clean_rule_with_trash`
  re-walks the rule rather than trusting front-end paths.
- An exclusion with reserved `rule_id = "*"` protects its variable pattern in
  every rule. It can only be created from a current scanned row, under the same
  containment and folder-root checks as a rule-specific exclusion. Every
  successful protection edit invalidates the UI preview, including edits made
  in Settings. A fresh analysis is required before confirmation.
- An exclusion whose rule is not in the current catalogue (the sandbox's while
  one is active) is listed as `orphaned`: it protects nothing. `*` and a rule
  that is listed but unavailable are never orphaned. Orphans are only removed
  on request, by `remove_orphaned_exclusions`, which takes no argument and
  recomputes them inside `update_exclusions_in`.
- One resolver decides where the per-user stores live
  (`src-tauri/src/paths.rs::config_dir`): `<exe dir>\WinCleaner` when a file
  named `portable.txt` sits next to the executable (content never read — a
  marker, not a configuration file), `%APPDATA%\WinCleaner` otherwise. Both
  `exclusions.toml` and `recycle-bin.toml` go through it rather than reading
  `%APPDATA%` themselves, so a store added later cannot quietly stay in the
  roaming profile. The **sandbox override keeps precedence** over both
  branches: `exclusions::store_path` checks the sandbox root first and returns
  before the resolver is ever called. Front-end settings (theme, language,
  update consent, usage statistics preference and install identifier, saved
  selections and cleanup history) are WebView2
  `localStorage` and are not moved by portable
  mode. `app_mode` hands the front end a single flag, never the directory.
- The command line (`src-tauri/src/cli.rs`) is **read-only and takes no
  path**: it deletes nothing, and the only file it writes is its own
  measurement cache (`recycle-bin.toml`, through the same `scan_rules_in` the
  window uses). There is no `--clean`: the confirmation before a deletion is an
  invariant, and an unattended flag would be the way around it. `--rules`
  accepts rule ids validated against the catalogue and nothing else — the same
  rule the IPC boundary obeys, extended to `argv` — and the printed report
  carries no path either. `main.rs` answers it before `tauri::Builder`, so
  `--analyze` opens no window; the measurement is `commands::scan_rules_in`
  itself, so the CLI can never drift from what the window shows. Exit codes:
  0 a run, 1 a scan error, 2 a bad argument.
- The exclusions store **fails closed**: the `exclusions.toml` of the directory
  named above (or `<sandbox root>\exclusions.toml` while a sandbox is active,
  so a sandbox never reads the user's real list) that is absent is an empty
  list, but one that exists and cannot be read or parsed makes scan and clean
  **error**, never proceed as if nothing were excluded. So does one that
  exists but says nothing: `save` writes `version = 1` at the top of every
  store, and `load` accepts a file holding that header, or — a store from
  before the header — the `exclusion` key every earlier `save` wrote
  (`exclusion = []` for an empty list). Zero bytes, blanks or comments only
  are what an interrupted write leaves and are refused, as is an unknown
  `version`. Written atomically: temporary file flushed with `sync_all`, then
  rename over the target. `commands::update_exclusions_in`
  holds the active-profile mutex through the whole load-modify-save transaction,
  so concurrent edits cannot overwrite each other or change stores mid-write.
- The Recycle Bin measurement cache (`src-tauri/src/recycle_cache.rs`,
  `recycle-bin.toml` in that same directory) **fails open**, the exact opposite
  of the exclusions store above, and that asymmetry is deliberate: a missing,
  unreadable or corrupt entry is ignored and rewritten, because a lost cache
  costs one slow Analyze while a lost exclusion costs a file. Nothing is ever
  deleted on the strength of a cached figure: `SHEmptyRecycleBinW` empties
  whatever is there. The clean reads the bin before emptying through the
  cache (`clean.rs::cached_recycle_query`, a fresh fingerprint per call),
  measures it again afterwards, and reports the difference as freed; items
  still there are reported as skipped. The key is the `LastWriteTime` of
  `<drive>\$Recycle.Bin\<current user SID>` per fixed drive plus the drive
  list; the query stays injected (`scan::RecycleQuery`) so tests use a
  `TempDir` store and a fake fingerprint, never the real bin.
- A `clean.rs::SkippedItem` is built through `SkippedItem::new`, never as a
  literal: the stable `code` (`in-use`, `access-denied`, `not-found`, `other`)
  is derived there from the raw message, so no call site can set one that
  disagrees with the sentence next to it. The window shows the translated
  code; the raw message stays in a `title` and in the JSON report.

## Browser process control

- `close_browser` and `quit_browser` (`commands.rs`) take an **executable
  name**, never a path or a pid: it is matched against `BROWSER_PROCESSES` and
  anything else is refused (`unknown-browser`), so no other program and no
  system process can be reached through them.
- A browser with a window on screen is closed gently first: `close_browser`
  posts `WM_CLOSE` to each visible top-level window of its processes that has
  no owner (`post_close_to_main_windows`; posted, never sent, so a browser
  asking "Leave site?" cannot hold the thread), never terminates anything,
  waits up to five seconds, and reports `closed`, `background` or
  `still-open`. The banner offers the forced quit of a browser that shows a
  window only after a `still-open` answer, behind a confirmation that says the
  windows will be lost.
- `quit_browser` refuses a browser that owns a visible window
  (`browser-has-window`) unless `with_windows` is set, re-checked at the
  moment of the call rather than trusted from the banner; only that forced-quit
  confirmation sets it. It terminates the main process first — one with no
  child marker on its command line: `--type=` for Chrome and Edge,
  `-contentproc` for Firefox (`commands::marks_child_process`) — and only then
  whatever outlived it. That second pass re-lists the browser by name and
  keeps the intersection with the pids found at the start
  (`commands::leftovers`): a pid alone proves nothing, Windows reuses them
  during the three-second wait. Both `Machine::list` and `running_browsers`
  keep only this user's processes in the current logon session
  (`commands::is_ours`, `ProcessIdToSessionId`), so the banner never counts
  another user's browser and the same account logged on twice (console plus
  RDP) does not lose the other session's browser; a session that cannot be
  read is skipped, the opposite of the owner check next to it, because such a
  process is not provably ours. The machine is behind `ProcessControl`, so no
  test ever terminates anything.

## Rules and deletion guards

- Every rule lives in `src-tauri/rules.toml`; allowed variables: TEMP,
  LOCALAPPDATA, APPDATA, USERPROFILE; the resolved path must be under the
  profile. Variable values go through `globset::escape` (a `[` in an account
  name used to send the walk outside the profile).
- Rules may set `min_age_hours` (default zero). The native `windows.temp`
  rule keeps files modified less than 24 hours ago; unknown and future
  modification times are kept too. The scan filters them, and the deletion
  guard checks the current timestamp again before removal or trash staging.
  A failed trash batch re-checks surviving paths before retrying them. Fixture
  temp junk is aged only inside disposable profiles.
- The empty-directory sweep (`clean.rs::remove_emptied_directories`) walks no
  tree: it tries only the parents of files deleted by this run, below the walk
  root that reached them, deepest first. A candidate must match the rule's
  include globs and no exclusion, tested against the folder itself as well
  (`dir/`, so a Folder exclusion `dir\**` keeps `dir`), be a real directory
  with no reparse point on it or above it, and pass the rule's age guard;
  `remove_dir` then fails on anything non-empty. An empty folder this run did
  not empty is never touched. Deleting a file restamps its folder, so the age
  guard reads each candidate's timestamp before the run deletes anything
  (`clean.rs::folders_old_enough`): under `windows.temp` a folder nothing had
  touched for 24 hours goes once this run empties it, and a fresher one stays.
- A native rule may set `label_fr`, `description_fr` and `category_fr`
  (`Option<String>`, serde default): the French name, warning and category
  shown when the interface is French. `src/lib/rule-i18n.ts` is the one place
  that picks the French field and falls back to the English one, used
  everywhere a rule's label or description reaches the screen, a live region,
  or the search/sort order — never `rule.label` or `rule.note` directly.
  Winapp2 (community) rules never set these and always read in English.
- The textual containment done at load time is not enough: it is **replayed on
  disk**. `scan.rs::confined_root` refuses any root carrying
  `FILE_ATTRIBUTE_REPARSE_POINT` or whose `canonicalize` form leaves the
  canonical profile; `clean.rs::deletable_path` requires, right before every
  deletion, a regular file that is not a reparse point and resolves under the
  profile. It opens the path on its last name itself
  (`FILE_FLAG_OPEN_REPARSE_POINT`), with delete access and no delete sharing,
  reads every check from that handle (attributes, size, modification time,
  `GetFinalPathNameByHandleW` against the canonical profile), and
  `Permanent` mode deletes through the same handle
  (`FILE_DISPOSITION_INFO_EX`, POSIX semantics, read-only files included as
  `remove_file` did): the file deleted is the file checked, and nobody can
  rename it away in between. `Trash` mode checks each file as it joins a batch
  of at most 500 (`clean.rs::TRASH_BATCH`), then again right before the shell
  call, after holding every folder from the profile down to each file open
  with traverse access and no delete sharing (`clean.rs::Pins`, the handle a
  process's current directory holds) until the batch and its retries are
  over: none of them can be renamed, deleted or replaced by a junction while
  the shell has the batch. That second check reads the file's handle only
  (`deletable_under_pins`): the pins have just proved the folders above it.
  Only the file's own name in such a folder could still be replaced, by
  another entry of that same folder, between that check and the shell's open
  (`docs/safety-harness.md`, "What it does not prove").
- The Recycle Bin costs a few milliseconds per item, whatever its size, so
  `Trash` mode hands the shell a folder as one item when the file-by-file run
  would have left nothing of it (`clean.rs::WholeFolder`): every file in it,
  at any depth, approved by this run, and every folder in it, itself
  included, one the empty-folder sweep would then remove — strictly below a
  walk root, matched by the rule, excluded by nothing, old enough — with no
  reparse point and no folder lacking an approved file. It is read once to
  plan the run and again at its flush, under the same pins, through a handle
  that keeps it in place while it is read; a folder that fails either read,
  or that a failed call left in place, gives its files back to the
  file-by-file path. Anything written into it between that read and the
  shell's rename goes to the bin with it (`docs/safety-harness.md`).
  The empty-folder sweep deletes through a handle opened on the folder itself
  too (`clean.rs::remove_empty_directory`). Never walk nor delete without
  going through those two guards (walkdir descends into its root even when that root is a junction, and
  `mklink /J` requires no privilege). Both also check lexical ancestors up to
  the profile boundary: a junction inside the profile is refused even when
  its target stays inside the profile or equals the profile root. Glob
  matching, including exclusions and wildcard-root expansion, is
  case-insensitive to preserve exclusions after case-only renames; walk roots
  are nested, and found files keyed, on case-folded paths, so one folder
  spelled two ways is walked and listed once. A name Win32 would reopen as
  another entry (a trailing dot or space, stripped on open, or an unpaired
  surrogate) is skipped and counted by the scan (`scan::reopens_as_itself`)
  and refused by `deletable_path`: `keep.\a.txt` would otherwise pass an
  exclusion written for `keep` and delete `keep\a.txt`.
- The guards above do not see hard links: a hard link is one more name on the
  same data, indistinguishable from a regular file (its handle's attributes
  and final path both place it under the profile). A hard link placed under
  the profile pointing at data located elsewhere will therefore be deleted —
  an accepted limitation, for lack of a counter-measure with no cost.
- A machine-specific load error (`MissingVar`, `OutsideProfile`, `UnsafeVar`)
  **disables the rule** (`Rule::unavailable_reason`) without preventing
  startup; only structural `rules.toml` errors stay fatal. A `..` written in a
  rule is structural; one that only appears in a variable's value is the
  machine (`UnsafeVar`). `UnavailableReason::from_error` is the one place
  that line is drawn, and it gives each machine error a stable code
  (`variable-missing`, `outside-profile`, `unsafe-variable`) and the variable
  it names: `RuleSummary` sends both next to the English `unavailable_reason`,
  and the window shows the translated code with the English as a tooltip.
- Inside the profile is not enough for the variable an include path starts
  with (`rules.rs::check_anchor`, `%USERPROFILE%` excepted): `UnsafeVar`
  disables every rule anchored to a value that is the profile itself, a
  user-data folder (`USER_DATA_SEGMENTS`) or anything under one, the folder of
  another allowed variable or a parent of one (`%LOCALAPPDATA%` holding
  `%TEMP%` is the default layout and allowed), or a value carrying an empty,
  `.`, `..`, or dot- or space-terminated segment below the profile, which the
  textual comparisons cannot judge. A `%TEMP%` set to `%LOCALAPPDATA%` would
  otherwise let `windows.temp` sweep it. Excludes are not checked: they never
  widen a deletion.
- `default_checked = false` in `rules.toml` for anything irreversible or
  hand-curated (recycle bin, recent items, crash dumps). The Clean button
  always goes through a confirmation that names the irreversible parts.
- The `recycle-bin` rule is always cleaned first (`commands.rs::cleaning_order`):
  otherwise it permanently destroys what the previous rules have just dropped
  into the bin.

## Operation lifetime and UI

- Scan and clean register a unique client operation id before entering the
  blocking worker. `cancel_operation` only signals that active id and does not
  need the operation permit. Walks and deletions cooperate; an OS shell call
  already in flight finishes before stopping. Trash batches stay bounded at
  500. Cancelled scans produce no usable preview. Cancelled cleanups return
  committed counts with `cancelled: true`, without claiming rollback.
- While a Clean deletes (`commands::is_cleaning`), a close request is
  refused with `prevent_close` and the window receives `close-blocked`; the
  front end points at Cancel. Exiting would lose the report mid-run. Scans
  and Space measurements close normally: they only read.
- `space_scan` and `space_explore` take an optional `operationId` registered
  the same way. A cancelled measurement returns `operation-cancelled` before
  `LastSpace` moves to a new generation, so the rows on screen keep their
  `scan_id` and stay revealable. Without an id the measurement cannot be
  stopped.
- `freed_bytes` means logical bytes permanently removed; `recycled_bytes`
  means logical bytes moved to the bin and still on disk. Neither is measured
  free-space gain. Progress counts a rule as done only when it finishes. JSON
  report schema 2 carries these metrics and completed/cancelled status.
- Saved selections are bounded to 20 names and reconciled against available
  catalogue ids when loaded. New rules are never added implicitly. Local
  history stores at most 20 runs with duration, mode and aggregate results;
  paths, rule labels and raw errors are excluded from storage and export.
  Both stores use separate sandbox keys; neither authorizes cleaning.

- `SandboxState` also guards scan, clean and sandbox transitions with a shared
  operation permit. Conflicting calls are refused, never queued: a queued clean
  could empty files the previous clean just moved into the bin. The Cleanup
  panel stays mounted across navigation so its pending state survives; a
  report stores the mode used by its clean rather than reading the picker.
- The application's permit also holds `<config_dir>\operation.lock` open
  without sharing (`SandboxState::with_user_lock`), so a copy in another
  session, or another build sharing the config directory, gets
  `operation-in-progress` too. A lock file that cannot be opened for any
  other reason leaves the in-process permit alone in charge. The command
  line keeps an in-process permit: it only analyses.
- That permit also covers Space measurements, startup reads and writes, and
  exclusion additions/removals. Keep it until the operation finishes, including
  the sandbox check and LastSpace recording. Space stays mounted across
  navigation; Startup stays mounted after its first visit. Both propagate busy
  state to App so Settings cannot change the profile underneath them. Cleanup
  waits for a pending exclusion and disables its actions at the DOM level,
  including for keyboard users.
- Front-end filters and sorts never renumber scan or Space indices. A Space
  remeasure hides old reveal actions and reconciles the location filter with
  the new roots. Presets replace the whole Cleanup selection and leave the
  Recycle Bin unchecked; category selection acts on visible, available rules.

## Windows integration and fixtures

- `%TEMP%` may be an 8.3 short path: `system_env` resolves it to its long form
  via `GetLongPathNameW`.
- The release binary has no console and aborts on panic. `run` installs a
  panic hook that appends one line to `<config_dir>\crash.log` and shows it
  in a message box; a window Tauri cannot create gets a message box too,
  pointing at the WebView2 Runtime. The command line keeps the default hook.
- The **Space screen is read-only**, and not merely by convention: there is no
  command behind it that deletes, moves or writes anything
  (`src-tauri/src/space.rs`, `space_commands.rs`). It
  measures the six known folders (`SHGetKnownFolderPath`, so an
  OneDrive-redirected folder is honoured), ranks what it finds and hands
  Explorer a path to show. Being read-only, its walk has its own reparse rule
  rather than the deletion guards (`space.rs::footprint`, `space_root`): it
  reads each reparse tag and refuses only name surrogates (junctions, symbolic
  links, mount points), so OneDrive Files On-Demand folders, whose cloud tag
  redirects nothing, are measured; an online-only file counts for its
  allocated size, not its logical one. A root must still resolve under the
  canonical profile, or it is refused and reported by name in
  `skipped_roots`. `space_reveal` takes a generation and **index** into
  `space_commands::LastSpace`, never a path, exactly like `add_exclusion`. It
  refuses while a sandbox is active: the folders it measures are the user's
  real ones.
- Space exploration resolves only a root/folder index in the current generation,
  rechecks containment, then measures that folder's own top 100 files and top
  20 subfolders. It retains only the overview and current bounded ranking;
  navigation invalidates older handles. Explorer reveal rechecks the path on
  disk before launching: the row's kind (`is_file`/`is_dir`, false for a link),
  the same tag rule, and where it resolves.
- Never a registry cleaner. Startup: we only write the `StartupApproved` blob
  (bit 0 = disabled), never a deletion, RunOnce is read-only. An entry whose
  approval value exists but cannot be read is left out of the list rather
  than shown with a guessed state. `startup.rs::Location` carries every key
  and the folder, so the tests list and toggle under
  `HKCU\Software\wincleaner-test` and a `TempDir`.
- Tests: never against the real profile, the real recycle bin or the real Run
  keys. `TempDir` and `HKCU\Software\wincleaner-test` only.
- The safety harness (`src-tauri/tests/safety_harness.rs`) must pass; a new
  rule needs a junk fixture in `src-tauri/src/sandbox.rs`, or the harness
  fails with "rule <id> matched no junk". See `docs/safety-harness.md`.
- The fixture builder lives in the **library** (`src-tauri/src/sandbox.rs`),
  not in `tests/`: Sandbox mode builds the very same tree on a user's machine
  so what they watch is what CI proves. While a sandbox is active the four
  rule variables all resolve inside its root, the recycle-bin query/empty are
  no-op stand-ins, `Trash` mode moves the file to `<root>\recycle-bin` instead
  of calling `trash::delete_all`, and both startup commands refuse.

## Update checks and webview permissions

- Two network destinations, both reached from Rust: GitHub for updates (below)
  and TelemetryDeck for the usage statistics
  ([next section](#usage-statistics)). One update call:
  `check_for_updates` (`src-tauri/src/update.rs`) does a single unauthenticated `GET` on
  `https://api.github.com/repos/CaseReed/wincleaner/releases/latest`, from
  **Rust**, never from the webview. Ten-second timeout, `User-Agent:
  wincleaner/<version>`, `Accept: application/vnd.github+json`, nothing else —
  no credential, no query string, no second request. Enforced on the agent
  itself, not just by convention (`update.rs::agent_config`):
  `.max_redirects(0)` (a 3xx from the endpoint is read as `Malformed`, never
  followed to a second host), `.https_only(true)`, `.proxy(None)` (ureq
  otherwise honours `HTTPS_PROXY`/`https_proxy` from the environment, which
  would silently add a hop). A second `check_for_updates` call within ten
  seconds of a **successful** previous call returns that previous result
  instead of opening another connection; a previous call that failed
  (offline, rate-limited, malformed...) is never cached, so the next call
  always retries immediately (`commands.rs::check_for_updates_with`) — see
  VM-8b for why the cooldown itself matters in `tauri dev`. It fires on a click, or once at startup when the user has said
  yes (`wincleaner.autoCheckUpdates`): a one-time question on first launch,
  shown until answered, or the Settings switch. Nothing is sent before a yes.
  Everything but `http_get` is pure and the transport is injected: tests never
  open a socket.
- A GitHub release answer is validated, not trusted verbatim
  (`update.rs::parse_release`): `tag_name` must re-parse as `semver::Version`
  (a non-semver tag is `Malformed`, not silently accepted) and stay within 64
  bytes, and `html_url` is kept only when it is
  `https://github.com/CaseReed/wincleaner/releases/tag/<tag>` byte-for-byte,
  the tag made of `[A-Za-z0-9._+-]` and not dots alone — a homoglyph host, a
  `javascript:` URL, `..`, `%`, `\`, `?` or `#` becomes `None` instead of
  reaching the Copy-link button. `published_at` is kept only as a short ISO
  8601 string. The response body is capped at 256 KiB and `notes` truncated
  to 20,000 characters before they ever reach the front end; a body over the
  cap, or not UTF-8, reads as `malformed`, not `offline`.
- Installing an update is a separate command, `update_install::install_update`,
  reached only from Settings after **Download and install** and its
  confirmation; the startup check never calls it. It takes the version the user
  confirmed (semver, re-checked against the manifest: `changed` otherwise),
  holds the operation permit until the process exits (refused with
  `operation-in-progress` during a scan, clean or sandbox change), and goes
  through `tauri-plugin-updater` built with `.no_proxy()` and an HTTPS-only,
  timeout-bounded client: one `GET` on
  `https://github.com/CaseReed/wincleaner/releases/latest/download/latest.json`
  then one on the installer it names, following GitHub's redirect to its
  download host. The minisign signature is checked against
  `plugins.updater.pubkey` before anything runs, and `requireSignedVersion`
  binds it to the announced version. On success the plugin starts the NSIS
  (`/P /UPDATE /R`) or MSI (`msiexec /passive`) installer and exits; an active
  sandbox is then swept by the next start like any other orphan.
  `can_install_update` is false unless the bundler patched the executable as
  NSIS or MSI (`tauri::utils::platform::bundle_type`): the portable executable
  and `tauri dev` keep the release link. `latest.json` lists only
  `windows-x86_64-nsis` and `windows-x86_64-msi`, no generic `windows-x86_64`, so
  a copy of unknown kind can never be handed an installer.
- The updater plugin is registered for that command only: no capability grants
  `updater:*`, so the webview cannot call its JavaScript API.
- Network-free CSP: `default-src 'self'; connect-src 'self' ipc:
  http://ipc.localhost; style-src 'self'; style-src-attr 'unsafe-inline';
  object-src/base-uri/frame-ancestors/form-action 'none'`. A distinct `devCsp`
  covers Vite HMR. Capabilities limited to `core:event:default` +
  `core:window:allow-set-theme`. `src/lib/tauri-config.test.ts` fails if the
  policy is loosened.
- The CSP does not cover top-level navigation. The `navigation-policy` plugin
  (`lib.rs::navigation_policy`) refuses any navigation whose origin is not
  `http://tauri.localhost`, plus `devUrl` only where Tauri loads it
  (`tauri::is_dev()`). It is a plugin hook so the `tauri.conf.json` window is
  covered too; `npm run test:native` has the page attempt a navigation and
  fails if it goes through.
- Fonts and icons are embedded (fontsource, lucide). The shadcn/ui Tailwind
  layer is vendored in `src/styles/shadcn-tailwind.css` (MIT, see
  `THIRD_PARTY_NOTICES.md`) rather than imported from the `shadcn` CLI
  package.
- Heavy commands (`scan`, `clean`, startup) run `async` + `spawn_blocking`: a
  sync command blocks the window.

## Usage statistics

- On by default, announced before anything is sent, off in one click
  (decided 2026-12-04; README "Anonymous usage statistics" is the public
  statement). The preference is `localStorage` `wincleaner.telemetry`
  (`src/lib/telemetry.ts`): absent on a first launch, which shows a card and
  writes `notified`; `notified` and `on` send at each start; `off` never sends
  and deletes `wincleaner.installId`. The first launch sends only if the card
  is acknowledged. Unreadable storage reads as `off`.
- One command, `telemetry::report_launch`, takes a random install identifier
  (refused unless it is a lowercase UUID), a new-install flag and the
  interface language (refused unless `en` or `fr`). Everything else is read
  by Rust: version, Windows build (registry `CurrentBuildNumber`), install type
  (`bundle_type()` or `portable.txt`), architecture. No path, name, size or
  rule can reach the request because none is an input.
  `a_signal_carries_exactly_the_documented_fields` pins the set; a new field
  changes that test, the README table and this section together.
- At most one request per process: a static flag is set before the request
  leaves and never cleared, so a failure is not retried until the next start.
  One `POST` of a JSON array to
  `https://nom.telemetrydeck.com/v2/namespace/com.jtavernier/` (ingest v2),
  through `update::agent_config` (HTTPS only, no redirect, no proxy, ten-second
  timeout); the answer's body is not read. The front end keeps the identifier
  only after a signal carrying it was accepted, so an install first opened
  offline is still counted once.
- The identifier is SHA-256 hashed before sending (TelemetryDeck hashes it
  again with its own salt). `TelemetryDeck.Acquisition.newInstallDetected`
  accompanies `TelemetryDeck.Session.started` the first time. Debug builds set
  `isTestMode`, which TelemetryDeck keeps out of production queries.
- The app ID and namespace are public values compiled in
  (`telemetry::APP_ID`, `INGEST_URL`). An empty `APP_ID` makes every call
  answer `disabled` without touching the network.

## Winapp2 conversion

- Winapp2 entries are converted into ordinary `rules::Rule` values and go
  through the same `check_rule_with` validation and the same containment and
  deletion guards as native rules — there is no separate Winapp2 deletion
  path.
- A converted Winapp2 path is denied by segment, not only by variable: the
  first segment under `%USERPROFILE%` may not be `Documents`, `Desktop`,
  `Pictures`, `Videos`, `Music`, `Downloads`, `OneDrive`, `Favorites`, `Links`,
  `Contacts`, `Saved Games` or `Searches`. `%UserProfile%\AppData\Local\`,
  `\AppData\Roaming\` and `%LOCALAPPDATA%\Temp\` are first normalised onto
  `%LOCALAPPDATA%`, `%APPDATA%` and `%TEMP%`, so one directory has one spelling
  and overlap detection cannot be fooled by an alias.
- A converted Winapp2 `FileKey` is also matched against an explicit app-content
  deny-list (`winapp2.rs::APP_CONTENT_DENY`): a path prefix or a file spec that
  names application payload rather than cache (`%LOCALAPPDATA%\Vortex-Updater`,
  `*.nupkg`). One table, one reason per line — never a heuristic on directory
  names. Refused keys are counted by `app_content_keys` (outside `dropped()`),
  entries left with no `FileKey` by `dropped_app_content`.
- The ten curated native rules take precedence: a converted Winapp2 rule
  whose paths overlap a native rule is dropped at conversion time
  (`dropped_overlap`), never counted or deleted twice.
- A Winapp2 rule is shown only when its `Detect`/`DetectFile` key matches on
  this machine, always carries `risk = medium` and `default_checked = false`,
  and lives in the `Applications` category, folded by default.
- `npm run winapp2:update` refreshes the embedded `Winapp2.ini` by hand; the
  application itself never fetches it (no runtime network). The rule base is
  CC-BY-SA-4.0, attributed in `THIRD_PARTY_NOTICES.md`.

## Development environment

Use Windows with the MSVC Rust toolchain and the prerequisites in
[README.md](../README.md#build-from-source). Rust tools normally live in
`%USERPROFILE%\.cargo\bin`. If Windows blocks a locally built executable,
inspect the actual build error and the [signing policy](code-signing.md);
disabling Smart App Control is not a routine build prerequisite.

For native window interaction and screenshots, use the available computer-use
plugin and its skill. A browser preview can check frontend layout but cannot
verify Tauri IPC, Windows registry access, or Recycle Bin behavior.

## Opt-in benchmarks

- `src-tauri/examples/scan_bench.rs` is an opt-in, read-only benchmark of a full Analyze (`cargo run --release --example scan_bench` from `src-tauri`), never run by `cargo test` or CI.
- `src-tauri/examples/space_bench.rs` is an opt-in, read-only benchmark of the
  Space measurement (`cargo run --release --example space_bench` from
  `src-tauri`), never run by `cargo test` or CI.
- `src-tauri/examples/trash_bench.rs` is an opt-in throughput benchmark for
  Recycle Bin deletion (`cargo run --release --example trash_bench` from
  `src-tauri`); it is never run by `cargo test` or CI, and it sends real files
  it creates itself to the real Recycle Bin.
