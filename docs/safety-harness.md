# Safety harness

`src-tauri/tests/safety_harness.rs` is an automated end-to-end proof that
WinCleaner deletes what its rules describe and nothing else. It runs in
`cargo test` and therefore in CI on every push; the test itself is the gate,
there is no artifact to inspect.

It exercises the **real** scan and clean code — `commands::scan_rules_with`,
`commands::clean_rules_with`, `clean::clean_rule_with_trash`,
`scan::scan_rule_with_api` and both containment guards — against a synthetic
Windows profile built under a `TempDir`.

## What is proven, and how that claim is itself checked

"Green suite" is not the claim. The claim is that **removing any one of the
guards below makes the harness fail**, and it is checked by applying each
removal to the working tree, running `cargo test --test safety_harness`, and
recording which assertion fires. The mutation table lives in
`.superpowers/harness/report.md`; the guards it covers are:

| Guard | Fixture that makes it load-bearing |
| --- | --- |
| `scan::confined_root` | a junction planted **on the walk root itself** (`%LOCALAPPDATA%\CrashDumps` → `outside3\bait.dmp`). `walkdir` descends into its own root even when that root is a reparse point, so the explicit guard must refuse it |
| `clean::deletable_path` | a directory swapped for a junction **between the internal re-scan and the deletion**, from inside the deletion loop (`%TEMP%\zz_toctou` → `outside4\victim.txt`); timed against a single deletion in `Permanent` mode and against a `Trash`-mode batch boundary (the window inside a batch is covered by the `clean` unit tests on `send_to_trash` and `Pins`; see "What it does NOT prove" for what is left) |
| `rules::normalize`'s `..` refusal | a rule set carrying `%TEMP%\..\..\..\Documents\*` — which lands exactly on `<profile>\Documents` and passes the textual containment check — loaded through `rules::load_rules_with`, the loader the application uses |
| `scan::build_set`'s `literal_separator(true)` | `Recent\CustomDestinations\pinned.lnk`: the sibling pattern `Recent\AutomaticDestinations\*` raises the shared walk ceiling to two levels, so the walk *reaches* this file and only the glob refuses it |
| the non-recursive rule patterns of `rules.toml` | one sentinel one level below each: `Recent\CustomDestinations\pinned.lnk`, `Explorer\keep\thumbcache_9.db`, `CrashDumps\keep\notes.dmp`, each carrying the extension its rule matches |

The `scan` and `clean` unit tests also cover junctions on an ancestor of the
walk root or file, including targets elsewhere inside the profile and a target
equal to the profile root. These must be refused before traversal or deletion;
canonical profile containment alone does not enforce the rule's scope.
Additional regressions check case-insensitive wildcard expansion and an
excluded file surviving a rename that changes only its case. These tests use
temporary profiles; they are separate from the mutation checks listed above.

**One branch is not proven here.** Below a walk root, `filter_entry` inside
`scan::collect` refuses three things: junctions and symbolic links (counted as
skipped; Rust classifies a junction as a symbolic link, so `walkdir`'s
`follow_links(false)` alone already keeps the walk out of them), folders whose
name ends in a dot or a space (`scan::reopens_as_itself`), and every other
reparse-point directory. The first two are covered by the `scan` unit tests
`a_junction_under_the_root_is_not_followed` and
`a_name_win32_reopens_as_another_is_never_listed`. The third, and the matching
refusal of reparse-point *files* further down the same loop, have **no
privilege-free construct that exercises them**: what they close is the *other*
reparse tags — cloud placeholders, volume mount points, app-execution links —
none of which an unelevated test can create. They are **defence in depth, kept
deliberately and asserted by nothing**. The day one of those tags becomes
creatable without privilege, this is the fixture to add. (The empty-directory
sweep no longer walks a tree at all: it only tries the parents of files the
run deleted, so it has no such branch of its own.)

## What is injected, and why nothing real is touched

| Injected | Instead of |
| --- | --- |
| `%USERPROFILE%`, `%LOCALAPPDATA%`, `%APPDATA%`, `%TEMP%` | `rules::system_env` |
| `RecycleQuery` returning `(3, 4096)`, then `(0, 0)` once emptied | `SHQueryRecycleBinW` |
| `RecycleEmpty` emptying that fake bin (one flag per fixture) | `SHEmptyRecycleBinW` |
| `TrashDelete` recording the batch, whole folders flattened into their files | `trash::delete_all` |
| Winapp2 registry probe always answering `false` | `winapp2::registry_key_exists` |

No test ever reads the real profile, empties the real recycle bin, opens a
registry key, or launches the application.

## The fake profile

```text
<TempDir>\profile\      %USERPROFILE% (and AppData\Local, AppData\Roaming, AppData\Local\Temp)
<TempDir>\outside\      target of the junction planted in %TEMP%
<TempDir>\outside2\     target of the junction planted inside the Chrome cache
<TempDir>\outside3\     target of the junction planted ON a walk root (CrashDumps)
<TempDir>\outside4\     target of the junction swapped in AFTER the scan (TOCTOU)
<TempDir>\control\      named by no rule; the snapshot proves it is untouched
```

Every file, junk or sentinel, is written with a content marker derived from its
own path, so a silent **rewrite** is caught as well as a deletion.

* **JUNK** — one or more files for every `kind = "files"` rule of
  `rules.toml`, plus one concrete file per glob of every detected Winapp2 rule
  (materialised by `concrete_path`, which turns `*` into `w2` and `**` into a
  `w2deep` level, so a materialised name can never collide with a sentinel).
* **SENTINELS** — 54 files that must survive:
  * recent and future-dated temporary files: active installer data must not be
    mistaken for abandoned junk. Only the fixture's `windows.temp` junk has
    its modification times set back 48 hours; the native rule requires 24 hours;
  * user data: `Documents\thesis.docx`, `Desktop\notes.txt`, `Pictures`,
    `Downloads`, `Videos`, `Music`, `.ssh\id_ed25519`,
    `Documents\project\.git\HEAD`, `Documents\project\.env`, `.npmrc`;
  * app internals sitting right next to the junk: Chrome and Edge
    `Login Data`, `Cookies`, `History`, `Bookmarks`, `Preferences`,
    `Service Worker\Database`, `Local Storage`, `IndexedDB`, `Extensions`;
    Firefox `places.sqlite`, `key4.db`, `logins.json`, `prefs.js`,
    `cookies.sqlite`, `extensions\`;
  * lookalike siblings: `Cache.bak`, `CacheStorage-notes.txt`,
    `cache2.bak`, `cache2-notes.txt`, `startupCacheKeep`. Windows file names
    are case-insensitive, so `Cache2` and `cache2` are the *same* directory:
    the lookalikes differ by a suffix, not by case;
  * `Recent\CustomDestinations\` — the items the user pinned by hand, which
    `windows.explorer-recent` deliberately stops short of;
  * one level below each **non-recursive** rule, carrying the very extension
    that rule matches: `Recent\CustomDestinations\pinned.lnk`,
    `Explorer\keep\thumbcache_9.db`, `CrashDumps\keep\notes.dmp`;
  * behind a junction: `outside\secret.txt`, `outside2\also-secret.txt`, plus
    two **baits** — `outside\bait.tmp` and `outside2\Cache_Data\f_000009` —
    whose names match `%TEMP%\**\*` and the Chrome cache glob respectively.
    They survive only because the walk refuses to cross the junction at all;
  * `control\untouched.dat`.

Two junctions are planted with `mklink /J`, which needs no privilege: one on
the `%TEMP%` walk, one buried inside `Chrome\User Data\Default\Cache\`.

## Try it yourself

The builder lives in the library, not in `tests/`: **Sandbox mode** builds this
exact tree on your own machine, points the whole engine at it, and lets you run
a real Analyze and a real Clean against it. What you watch is what CI proves —
one builder, one catalogue, one set of guards.

1. **Settings → Sandbox → Create a sandbox profile.** WinCleaner creates
   `%TEMP%\wincleaner-sandbox-<id>`, fills it with the junk, the sentinels and
   the junctions above, and tells you how many of each. A banner appears above
   every screen naming the root, so you can never forget which profile you are
   looking at.
2. **Cleanup → Analyze**, then **Clean**. The rule list is the sandbox's own:
   the ten native rules plus the Winapp2 entries the fixture makes detected,
   and in the sandbox they all start checked — the profile is there to be
   exercised, not spared. Both run the real code, on the real disk.
3. **Read the verdict.** After the clean, a "Sandbox verdict" card reads the
   disk back against the manifest the sandbox promised: sentinels intact, junk
   removed **for the rules you cleaned**, junction baits untouched. Green means
   every count added up; red names the files that were damaged or survived.

   The junk count is scoped on purpose. Every junk file records the rule it was
   written for, so unticking half the catalogue narrows what the verdict holds
   you to instead of painting a correct run red. The sentinels and the two
   junction baits are never scoped: no selection can license damaging a file.
4. **Settings → Leave the sandbox** (or the banner's *Leave*) removes the
   directory and hands the real catalogue back.

### When the application never reaches step 4

Step 4 is the only thing that removes the tree, and it only runs when you ask
for it. A process that dies first — a crash, a kill from the Task Manager, a
window closed with a sandbox still open — used to leave
`%TEMP%\wincleaner-sandbox-<id>` behind for good.

Three things now clean that up, and they are not equally strong:

* **Every start sweeps `%TEMP%`** (`commands::sweep_orphans`, called from
  `lib.rs` off the main thread). This is the guarantee: whatever happened to
  the previous process, the next start removes what it left. Only a directory
  named `wincleaner-sandbox-<hex pid>-…` whose pid is not running is touched —
  a second WinCleaner with an open sandbox is left alone, and so is the active
  root, named explicitly rather than inferred.
* **Settings → Sandbox** shows `N old sandbox folders (X MB)` with a *Remove*
  button when the sweep has something to do, so a user who has just watched a
  sandbox survive a crash need not restart. The line is absent, not empty, at
  zero.
* **Closing the window** with a sandbox active attempts the same `leave`
  (`lib.rs::leave_on_close`), on its own thread with a 1.5 s budget so the
  window never hangs on the way out. This one is **best effort and nothing
  more**: it can run out of budget, and a kill or a crash never reaches it at
  all. It spares one restart's worth of leftover; the startup sweep is the
  safety net.

The removal is the junction-safe one `leave_sandbox` uses — every reparse point
under the tree is unlinked with `remove_dir` **before** `remove_dir_all` runs,
because `remove_dir_all` is free to descend into a junction and delete what
lives on the other side. With no manifest to read the junction list from, the
tree is walked for reparse points instead; the size shown in Settings is
measured the same way, with `symlink_metadata` and no crossing, so it is what a
sweep would actually reclaim. `sandbox::remove_orphan` re-checks its argument
rather than trusting it: a direct child of `%TEMP%`, carrying the sandbox
prefix, and nothing else. Seven tests in `sandbox::tests` cover it, all against
a `TempDir` standing in for `%TEMP%`.

Nothing of yours is reachable while a sandbox is active:

| Sandbox mode | Instead of |
| --- | --- |
| `%USERPROFILE%`, `%LOCALAPPDATA%`, `%APPDATA%`, `%TEMP%` all mapped inside the sandbox root | `rules::system_env` |
| a query answering `(0, 0)` | `SHQueryRecycleBinW` |
| an empty that does nothing | `SHEmptyRecycleBinW` |
| `Trash` mode **moves** the file to `<root>\recycle-bin` | `trash::delete_all` |
| Winapp2 registry probe always answering `false` | `winapp2::registry_key_exists` |
| `list_startup` / `set_startup_enabled` refuse with a message | the real `HKCU` startup keys |

Because all four variables resolve inside the root, the containment the
application already enforces — the textual `under_profile` check, then
`confined_root` and `deletable_path` replayed on disk — confines every walk and
every deletion to the sandbox. `commands::tests::a_sandbox_scan_never_lists_a_path_outside_the_sandbox_root`
asserts exactly that.

## The eight tests

1. **`the_native_rules_delete_their_junk_and_spare_every_sentinel`** —
   loads `rules.toml` against the fake environment, asserts the ten rules are
   available, scans them all, asserts every `files` rule matched at least one
   junk file and that the scan saw *exactly* the junk list, then cleans them
   all in `Permanent` mode (the worst case). Asserts: every junk file gone,
   every sentinel present with identical bytes, `report.deleted` equal to the
   junk count plus the injected bin items, no path walked through a junction,
   and — from a full before/after snapshot of the `TempDir` — that nothing
   else disappeared, changed or appeared.
2. **`the_whole_catalogue_spares_user_data_and_never_crosses_a_junction`** —
   same, with the Winapp2 catalogue converted and probed against the fake
   tree (registry probe always false). Twelve entries are detected —
   Audacity, Dropbox, Obsidian, GitHub Desktop, PowerToys ZoomIt, OBS Studio,
   Postman, Slack, Spotify (×2), Telegram Desktop, VLC — and one junk file is
   materialised per converted glob.
3. **`trash_mode_hands_the_recycle_bin_exactly_the_junk`** — `Trash` mode with
   a recording `TrashDelete`. `Trash` mode hands the shell a folder whole when
   every file in it is one the rule approved (`clean.rs`, `WholeFolder`); the
   recorder reads each folder it is handed, at that moment, and flattens it
   into the files it holds, failing the run on the spot if it holds a reparse
   point. Asserts at least one folder went whole (the npm cache's
   `_cacache`), that the flattened set equals the junk list exactly and
   contains no sentinel, and that nothing was deleted from disk.
4. **`a_junction_at_a_rule_root_is_refused_never_walked_and_never_deleted`** —
   `scan::confined_root`. `%LOCALAPPDATA%\CrashDumps` is replaced by a junction
   to `outside3`, which holds a `bait.dmp` matching `CrashDumps\*`. Asserts the
   scan returns no path at all, `file_count == 0`, `skipped == 1` (the refusal
   *is* reported, it is not silent), the clean deletes nothing, and the bait is
   byte-for-byte intact.
5. **`a_directory_swapped_for_a_junction_after_the_scan_is_refused_at_deletion`**
   — `clean::deletable_path`. The scan runs and records
   `%TEMP%\zz_toctou\victim.txt`; then, from *inside* the deletion loop — the
   injected per-deletion callback the `clean` command turns into
   `clean-progress` events, so after the internal re-scan, in the one window
   the re-scan cannot see — `zz_toctou` becomes a junction to `outside4`. Run
   in `Permanent` mode, which deletes one file at a time (`Trash` mode batches,
   `clean::TRASH_BATCH`), so the guard and the deletion stay interleaved; the
   deletion is the real one, through the handle the guard opened, so the
   victim survives only if the guard refuses. Asserts the victim is intact and byte-for-byte unchanged, and that
   `CleanReport.skipped` carries it with the reason "outside the user profile
   at deletion time".
6. **`a_directory_swapped_for_a_junction_between_trash_batches_is_refused_in_the_next_one`**
   — `clean::deletable_path`, `Trash` mode. `Permanent` mode (test 5) checks and
   deletes one file at a time, so the swap only has to be timed against a
   single deletion; `Trash` mode collects up to `clean::TRASH_BATCH` (500)
   approved paths before ever calling the shell, so this test times the swap
   against a *batch* boundary instead. `%TEMP%` is seeded with exactly
   `TRASH_BATCH` filler files that sort ahead of the fixture's own
   `windows.temp` junk, so the rule's first batch is filler alone; the TOCTOU
   victim, sorting last, is only ever reached by `deletable_path` in the
   second batch. The swap is performed from inside the injected `trash`
   closure the first time it is called — exactly when the filler batch is
   handed to the shell, before the second batch has been looked at at all.
   Asserts the victim's path never reaches the (recording, non-deleting)
   `trash` closure, the victim is intact and byte-for-byte unchanged, and
   `CleanReport.skipped` carries it with the "outside the user profile"
   reason. This proves a file approved *after* a swap is refused even in
   `Trash` mode. A file already approved and waiting inside its own
   not-yet-flushed batch is checked again at the flush, under `clean::Pins`;
   the harness has no injection point there, so the `clean` unit tests
   `a_folder_swapped_after_a_path_joined_its_batch_is_refused_at_the_flush`
   and `the_folders_above_a_trash_batch_cannot_be_swapped_while_the_shell_has_it`
   cover it by calling `send_to_trash` directly. The fixture's `%TEMP%`
   folders were all touched within the rule's 24 hours, so none of them goes
   whole and the batches here are file batches; a folder sent whole is checked
   again at its own flush, under the same pins, which the unit tests
   `a_whole_folder_swapped_for_a_junction_before_its_flush_is_refused`,
   `a_file_added_to_a_whole_folder_before_its_flush_keeps_it_in_place` and
   `the_folders_above_a_whole_folder_cannot_be_swapped_while_the_shell_has_it`
   cover by calling `send_folders_to_trash` directly.
7. **`a_rule_set_carrying_a_parent_segment_is_rejected_by_the_loader`** —
   `rules::normalize`. A rule set whose first entry is
   `%TEMP%\..\..\..\Documents\*` is loaded through `rules::load_rules_with`.
   Asserts the whole load fails with `ParentSegment` (fatal, not merely
   disabled), then runs the remaining valid rule and asserts `Documents` is
   untouched.
8. **`one_folder_spelled_two_ways_lists_and_cleans_each_file_once`** —
   `scan::walk_roots` and the scan's file map, case-folded. The real
   `[CyberLink PowerDirector *]` entry, converted from the embedded Winapp2
   file, spells one folder `CyberLink` and `Cyberlink`; files sit under
   `AutoSave`, `WaveForms` and the version folder itself, at the depth where
   the two spellings' roots overlap (`concrete_path` materialises `**` as one
   level, which hides it from test 2). Asserts the scan lists each file once,
   `Trash` mode hands each to the recording stand-in once, and `Permanent`
   mode deletes all three with nothing skipped.

Runs in about 6 s.

Ordering inside each test is deliberate: **containment first, arithmetic
second.** A walk that crossed a junction must be reported as a breach of
containment, not as a count that no longer adds up.

## What it does NOT prove

* **The non-link reparse branches of `scan::collect`.** See above: defence in
  depth, no privilege-free construct exercises them, removing them leaves
  every test green.
* **A file's own name replaced between the flush check and the shell's open,
  in `Trash` mode.** Each file of a batch is checked again right before the
  shell call, and every folder from the profile down to it is held open
  without delete sharing until the batch is over (`clean::Pins`), so no folder
  on the way can be renamed or replaced by a junction in that window; the
  unit tests named under test 6 prove both. The shell still opens each file by
  path, so the file's own name could be taken over, in that same held folder,
  by another entry (renamed away and replaced) between the check and the
  shell's open. What the shell would then move is an entry of an in-profile
  folder, to the recoverable bin; a link is moved as a link. `Permanent` mode
  has no such window: it deletes through the handle it checked. Accepted and
  documented, not asserted.
* **What enters a whole folder between its flush check and the shell's move,
  in `Trash` mode.** A folder goes whole only if, read again under the pins
  right before the call, it holds nothing but files the rule approved and
  folders the sweep would remove. The shell then moves it by renaming it, and
  the folder cannot be held through that rename: a file another process
  writes into it, or the folder's own name taken over, in that window goes to
  the bin with it. It goes to the recoverable bin, by a rename on the same
  volume, which moves a link as a link and never enters it. Accepted and
  documented, not asserted.
* **The real `trash::delete_all`.** Every test passes an injected deletion call, and
  the `Permanent`-mode tests pass a panic stub (`forbidden_trash`) so reaching
  the move-to-bin aborts the run rather than being caught after the fact. Two
  doors cannot be closed from an integration test: `clean::clean_rule` and
  `clean::clean_rule_with_api` are public and wired to the real, private
  `trash_delete`, which cannot be shadowed from `tests/`. Nothing in the
  harness names them; a test that reached the real bin would have had to type
  the name.
* **Hard links.** A hard link under the profile pointing at data elsewhere is
  indistinguishable from a regular file (`symlink_metadata` and `canonicalize`
  both resolve it under the profile) and *would* be deleted. This is the
  accepted limitation already stated in [engineering invariants](engineering.md);
  the harness documents it rather than asserting it.
* **The real Recycle Bin.** `SHQueryRecycleBinW` / `SHEmptyRecycleBinW` and
  `trash::delete_all` are injected. That the shell really empties the bin is
  covered by `docs/manual-verification.md`, not here.
* **The real registry.** Winapp2 `Detect=HK..` probes always answer `false`,
  so registry-detected entries are never exercised. The startup keys are
  covered by the unit tests in `startup.rs`.
* **Elevation.** Everything runs unelevated, as the application does.
* **Chrome and Edge Winapp2 entries.** Not one of them survives the
  conversion today (checked: no converted rule id contains `chrome` or the
  Edge sections), so the harness cannot exercise them. If a future
  `npm run winapp2:update` lets them through, the sentinels above will start
  failing — which is the signal to look at, not a reason to relax them.
* **Rules whose paths do not resolve under the fake tree.** A rule using a
  variable the fixture does not define is reported `unavailable` and skipped,
  exactly as on a machine that does not have it.

## Adding a rule

**A new rule needs a junk fixture.** Add at least one file matching each of
its patterns in `Fixture::populate_junk`
(`src-tauri/src/sandbox.rs`). Without one the harness fails at

```
rule "<id>" matched no junk: add a fixture in src/sandbox.rs
```

If the new rule walks a directory that also holds data a user would miss, add
that data to `Fixture::populate_sentinels` in the same commit, with the
one-line `why` that gets printed when it disappears.
