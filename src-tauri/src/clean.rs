use crate::cancellation::Cancellation;
use crate::rules::{
    canonical_profile_with, meets_min_age, system_env, EnvLookup, Risk, Rule, RuleError, RuleKind,
};
use crate::scan::{
    build_set, has_reparse_ancestor, is_reparse_point, query_recycle_bin, reopens_as_itself,
    scan_rule_cancellable, to_slash, walk_roots_cancellable, RecycleQuery,
};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CleanMode {
    Trash,
    Permanent,
    Auto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SkippedItem {
    pub path: String,
    /// The raw message, verbatim, from the shell or from `std::io`. Kept for
    /// the JSON report and for a tooltip; never the sentence the screen shows.
    pub reason: String,
    /// One of `SKIP_*` below: a stable code the window turns into its own
    /// localized sentence, the same contract `update.rs` and
    /// `exclusions::RULE_ROOT_CODE` already use. The raw message the shell
    /// hands back for a locked file names an `Unknown` error whose
    /// description is "Some operations were aborted" — accurate, and no use
    /// to anyone reading a cleanup report.
    pub code: String,
}

/// The file is open somewhere else, or the shell gave up on the batch holding
/// it. Windows sharing (32) and lock (33) violations, and the shell's own
/// "Some operations were aborted".
pub const SKIP_IN_USE: &str = "in-use";
/// The file is there and we may not touch it: access denied (5), or the
/// system refusing the file outright (1920, a cloud placeholder or a
/// filter driver).
pub const SKIP_ACCESS_DENIED: &str = "access-denied";
/// It went away between the scan and the deletion (2, 3).
pub const SKIP_NOT_FOUND: &str = "not-found";
/// Anything else, including our own guard refusals.
pub const SKIP_OTHER: &str = "other";

/// Classifies a raw failure message into one of the four codes.
///
/// Matching on the text is deliberate: the two sources are `std::io::Error`,
/// whose `Display` ends in `(os error N)`, and the `trash` crate, whose
/// `Display` wraps a `Debug` of its own error. From trash 5.4.0 a refused
/// item reads `Os { code: …, description: "windows error: <path>: <reason>
/// (0x80270027)" }`: the HRESULT is the last `(0x…)` in the text, either a
/// copy engine code (`sherrors.h`, facility 0x27) or a Win32 error wrapped
/// as `0x8007xxxx`. A batch cancelled as a whole still reads `Unknown {
/// description: "Some operations were aborted" }`. One classifier over the
/// string covers every source without a second path only one of them takes.
pub fn skip_code(reason: &str) -> &'static str {
    if let Some(os) = os_error_number(reason) {
        return win32_skip_code(os);
    }
    if let Some(hresult) = hresult_number(reason) {
        match hresult {
            // COPYENGINE_E_SHARING_VIOLATION_SRC / _DEST
            0x8027_0027 | 0x8027_0028 => return SKIP_IN_USE,
            // COPYENGINE_E_REQUIRES_ELEVATION, _ACCESS_DENIED_SRC / _DEST,
            // _ACCESSDENIED_READONLY
            0x8027_0002 | 0x8027_0021 | 0x8027_0022 | 0x8027_003F => return SKIP_ACCESS_DENIED,
            // COPYENGINE_E_PATH_NOT_FOUND_SRC / _DEST
            0x8027_0023 | 0x8027_0024 => return SKIP_NOT_FOUND,
            // HRESULT_FROM_WIN32: the low word is the Win32 error.
            h if h >> 16 == 0x8007 => return win32_skip_code((h & 0xFFFF) as i32),
            _ => {}
        }
    }
    if reason.contains("operations were aborted")
        || reason.contains("being used by another")
        || reason.contains("in use by another process")
    {
        return SKIP_IN_USE;
    }
    SKIP_OTHER
}

fn win32_skip_code(error: i32) -> &'static str {
    match error {
        32 | 33 => SKIP_IN_USE,
        5 | 1920 => SKIP_ACCESS_DENIED,
        2 | 3 => SKIP_NOT_FOUND,
        _ => SKIP_OTHER,
    }
}

/// The `N` of a trailing `(os error N)`, when there is one.
fn os_error_number(reason: &str) -> Option<i32> {
    let start = reason.rfind("(os error ")? + "(os error ".len();
    let rest = &reason[start..];
    let end = rest.find(')')?;
    rest[..end].trim().parse().ok()
}

/// The value of the last `(0x…)` holding exactly eight hex digits: the
/// HRESULT the `trash` crate puts after its reason. `windows-result` prints
/// it upper case (`0x80070020`), the crate's own items lower case.
fn hresult_number(reason: &str) -> Option<u32> {
    reason.rmatch_indices("(0x").find_map(|(at, _)| {
        let digits = reason.get(at + 3..at + 11)?;
        if reason.get(at + 11..at + 12) != Some(")") {
            return None;
        }
        u32::from_str_radix(digits, 16).ok()
    })
}

impl SkippedItem {
    /// The one place a skipped item is built: the code is derived from the
    /// message rather than passed in, so no call site can forget it or invent
    /// one of its own.
    pub fn new(path: impl Into<String>, reason: impl Into<String>) -> Self {
        let reason = reason.into();
        let code = skip_code(&reason).to_string();
        Self {
            path: path.into(),
            reason,
            code,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct CleanReport {
    /// Logical size permanently removed, not a measurement of free disk space.
    pub freed_bytes: u64,
    /// Logical size moved to the Recycle Bin, still occupying the volume.
    #[serde(default)]
    pub recycled_bytes: u64,
    /// Files removed from their original location, in either mode.
    pub deleted: u64,
    pub skipped: Vec<SkippedItem>,
    /// Completed actions remain committed when the user stops a cleanup.
    #[serde(default)]
    pub cancelled: bool,
}

impl CleanReport {
    pub fn merge(&mut self, other: CleanReport) {
        self.freed_bytes += other.freed_bytes;
        self.recycled_bytes += other.recycled_bytes;
        self.deleted += other.deleted;
        self.skipped.extend(other.skipped);
        self.cancelled |= other.cancelled;
    }
}

/// Emptying of the recycle bin, injected to stay testable.
pub type RecycleEmpty<'a> = &'a dyn Fn() -> Result<(), String>;

/// Moving files to the recycle bin, injected to stay testable.
///
/// `trash::delete_all` is the only deletion path that reaches outside the tree
/// it is given: it hands the files to the shell, which files them in the real
/// recycle bin of the volume. A test exercising `CleanMode::Trash` for real
/// would therefore litter the recycle bin of whoever runs the suite. This
/// injection point exists so the safety harness can run the whole `Trash`
/// path — re-scan, `deletable_path` guard, emptied-directory sweep — while
/// recording the paths instead of handing them to the shell.
///
/// The slice is what makes the mode usable at all: see `TRASH_BATCH`.
pub type TrashDelete<'a> = &'a dyn Fn(&[PathBuf]) -> Result<(), String>;

/// How many approved paths go to the recycle bin in one call.
///
/// On Windows one `trash::delete_all` is one `IFileOperation`, whose fixed cost
/// — COM plumbing, the shell's own progress reporting, one undo record — is
/// what dominates a bin full of small files. Handing them over one at a time
/// measured about 75 files/s on a real profile: 59,000 files took thirteen
/// minutes. The batch is what that number is divided by.
pub const TRASH_BATCH: usize = 500;

/// Called after each deletion step with the running counts of the rule being
/// cleaned: `(processed_files, processed_bytes)`. A step is one file in `Permanent` mode,
/// one batch in `Trash` mode. Injected, like `TrashDelete`, so the sequence the
/// front end draws is asserted without a Tauri application — the caller decides
/// how often that becomes an event (`commands.rs::PROGRESS_EVERY`).
pub type CleanTick<'a> = &'a mut dyn FnMut(u64, u64);

/// The real one. Separate function so `clean_rule_with_api` can name it.
fn trash_delete(paths: &[PathBuf]) -> Result<(), String> {
    trash::delete_all(paths).map_err(|e| e.to_string())
}

/// One entry approved by `deletable_path` and waiting for its batch: the
/// canonical path handed to the shell, the size credited on success, and the
/// scanned path a failure is reported against (`skipped` never shows the
/// verbatim `\\?\` form).
type Approved = (PathBuf, u64, String);

/// Hands one batch to the recycle bin, then falls back to one call per file if
/// that fails.
///
/// The shell moves by path, so a path approved when it joined the batch is
/// approved again here, right before the call, and every folder between the
/// profile and each file is held open first (`Pins`) until the batch and its
/// retries are over: from that check to the shell's own open, none of those
/// folders can be renamed, deleted or replaced by a junction. A file whose
/// folders cannot be held, or that fails the second check, is skipped.
///
/// The shell reports a failed `IFileOperation` as a single error for the whole
/// lot: without the retry, one locked file would cost the other 499 their place
/// in `deleted` and name none of them in `skipped`. The fallback pays a batch's
/// worth of calls only on the batch that failed.
///
/// Every file credited is also added to `deleted_paths`, under its scanned
/// path: the emptied-directory sweep only tries the folders those files left.
fn send_to_trash(
    batch: &[Approved],
    trash: TrashDelete,
    report: &mut CleanReport,
    deleted_paths: &mut Vec<String>,
    profile_canon: &Path,
    min_age_hours: u32,
    cancellation: &Cancellation,
) {
    if cancellation.is_cancelled() {
        report.cancelled = true;
        return;
    }
    // Dropped when this function returns, after the batch and its retries.
    let mut pins = Pins::default();
    let mut ready: Vec<Approved> = Vec::with_capacity(batch.len());
    for (real, _, scanned) in batch {
        let checked = pins
            .hold(real, profile_canon)
            .and_then(|()| deletable_under_pins(real, min_age_hours));
        match checked {
            Ok(file) => {
                let (real, size) = file.close();
                ready.push((real, size, scanned.clone()));
            }
            Err(reason) => report
                .skipped
                .push(SkippedItem::new(scanned.clone(), reason)),
        }
    }
    if ready.is_empty() {
        return;
    }
    let batch = ready.as_slice();
    let paths: Vec<PathBuf> = batch.iter().map(|(real, _, _)| real.clone()).collect();
    if trash(&paths).is_ok() {
        report.deleted += batch.len() as u64;
        report.recycled_bytes += batch.iter().map(|(_, size, _)| size).sum::<u64>();
        deleted_paths.extend(batch.iter().map(|(_, _, scanned)| scanned.clone()));
        report.cancelled |= cancellation.is_cancelled();
        return;
    }
    for (real, size, scanned) in batch {
        report.cancelled |= cancellation.is_cancelled();
        // A failed shell operation may already have moved this file. Only an
        // explicit NotFound proves its name disappeared: access failures must
        // not be mistaken for successful moves, including after cancellation.
        match std::fs::symlink_metadata(real) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                report.deleted += 1;
                report.recycled_bytes += size;
                deleted_paths.push(scanned.clone());
                continue;
            }
            Err(error) => {
                report
                    .skipped
                    .push(SkippedItem::new(scanned.clone(), error.to_string()));
                continue;
            }
            Ok(_) => {}
        }
        if report.cancelled {
            continue;
        }
        // A retry is a new deletion attempt: the batch may have taken time,
        // and the file may have been edited or replaced meanwhile (its
        // folders are still held). Recheck every guard even for rules without
        // an age restriction.
        let (retry_path, retry_size) = match deletable_under_pins(real, min_age_hours) {
            Ok(file) => file.close(),
            Err(reason) => {
                report
                    .skipped
                    .push(SkippedItem::new(scanned.clone(), reason));
                continue;
            }
        };
        let reason = match trash(std::slice::from_ref(&retry_path)) {
            Ok(()) => None,
            Err(_)
                if std::fs::symlink_metadata(&retry_path)
                    .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound) =>
            {
                None
            }
            Err(reason) => Some(reason),
        };
        match reason {
            None => {
                report.deleted += 1;
                report.recycled_bytes += retry_size;
                deleted_paths.push(scanned.clone());
            }
            Some(reason) => report
                .skipped
                .push(SkippedItem::new(scanned.clone(), reason)),
        }
    }
}

/// A folder `Trash` mode hands the shell as one item instead of file by file.
///
/// The recycle bin costs a fixed few milliseconds per item, whatever its size:
/// a `%TEMP%` holding 143,000 files, three quarters of them in a hundred
/// copies of one extracted application, took a quarter of an hour file by
/// file. A folder goes whole only where the file-by-file run would have left
/// nothing of it: every file in it, at any depth, is one this run approved,
/// and every folder in it, itself included, is one the emptied-directory
/// sweep would then have removed (`remove_emptied_directories`: strictly
/// below a walk root, holding an approved file, matched by the rule, excluded
/// by nothing, old enough). Nothing else may be inside — no reparse point, no
/// folder without an approved file, no file the scan did not list — so the
/// disk ends up as the file-by-file run leaves it, the content in the bin as
/// one restorable folder.
///
/// It is checked twice, like a file: when the run is planned
/// (`TrashPlan::assess`), and again under `Pins`, right before the shell call
/// (`send_folders_to_trash`).
#[derive(Debug)]
struct WholeFolder {
    /// As walked: the spelling the scanned paths of its files start with.
    path: PathBuf,
    /// The files inside, as indices into the scanned paths, with their sizes.
    files: Vec<(usize, u64)>,
}

/// One step of `Trash` mode: a scanned file, by its index, or a whole folder.
enum TrashItem {
    File(usize),
    Folder(WholeFolder),
}

/// Deeper than this, a folder is never sent whole: `assess` recurses once per
/// level, and its files simply go one by one.
const MAX_WHOLE_DEPTH: usize = 64;

/// What `Trash` mode needs to tell the whole folders from the scanned paths:
/// the same facts the emptied-directory sweep judges a folder by.
struct TrashPlan<'a> {
    paths: &'a [String],
    /// Each scanned path's index, under its case-folded slash form.
    scanned: HashMap<String, usize>,
    /// The folders the sweep could try (`parent_folders`).
    folders: HashMap<String, PathBuf>,
    roots: &'a [String],
    include: &'a globset::GlobSet,
    exclude: &'a globset::GlobSet,
    old_enough: Option<&'a HashSet<String>>,
    min_age_hours: u32,
}

impl<'a> TrashPlan<'a> {
    #[allow(clippy::too_many_arguments)]
    fn new(
        paths: &'a [String],
        roots: &'a [String],
        include: &'a globset::GlobSet,
        exclude: &'a globset::GlobSet,
        old_enough: Option<&'a HashSet<String>>,
        min_age_hours: u32,
    ) -> Self {
        TrashPlan {
            paths,
            scanned: paths
                .iter()
                .enumerate()
                .map(|(index, path)| (folded(Path::new(path)), index))
                .collect(),
            folders: parent_folders(paths, roots),
            roots,
            include,
            exclude,
            old_enough,
            min_age_hours,
        }
    }

    /// Whether the sweep would remove `dir` once the run emptied it. `key` is
    /// its folded form, and must be one of `folders`.
    fn sweepable(&self, key: &str, dir: &Path) -> bool {
        let slash = to_slash(&dir.to_string_lossy());
        // Never a walk root, nor a folder holding one: a rule may walk a root
        // that lies inside another rule pattern's root.
        !self
            .roots
            .iter()
            .any(|root| root.starts_with(&format!("{key}/")))
            && self.old_enough.is_none_or(|old| old.contains(key))
            && self.include.is_match(&slash)
            && !self.exclude.is_match(&slash)
            && !self.exclude.is_match(format!("{slash}/"))
    }

    /// The files of `dir`, with their sizes, when the whole folder may go.
    /// Otherwise `None`, and the whole folders found below it are added to
    /// `whole`. Reads the folder from disk, entries' own attributes only:
    /// nothing below a reparse point is ever entered.
    fn assess(
        &self,
        dir: &Path,
        depth: usize,
        whole: &mut Vec<WholeFolder>,
    ) -> Option<Vec<(usize, u64)>> {
        let key = folded(dir);
        if depth > MAX_WHOLE_DEPTH || !self.folders.contains_key(&key) {
            // No approved file below it: nothing in it can go whole.
            return None;
        }
        let entries = std::fs::read_dir(dir).ok()?;
        let now = std::time::SystemTime::now();
        let mut goes_whole =
            self.sweepable(&key, dir) && dir.file_name().is_some_and(reopens_as_itself);
        let mut files: Vec<(usize, u64)> = Vec::new();
        let mut inner: Vec<WholeFolder> = Vec::new();
        for entry in entries {
            let Ok(entry) = entry else {
                goes_whole = false;
                continue;
            };
            let Ok(md) = entry.metadata() else {
                goes_whole = false;
                continue;
            };
            let path = entry.path();
            if is_reparse_point(&md) || !reopens_as_itself(&entry.file_name()) {
                goes_whole = false;
            } else if md.is_dir() {
                match self.assess(&path, depth + 1, whole) {
                    Some(found) => inner.push(WholeFolder { path, files: found }),
                    None => goes_whole = false,
                }
            } else {
                match self.scanned.get(&folded(&path)) {
                    Some(&index)
                        if md.is_file()
                            && meets_min_age(self.min_age_hours, md.modified().ok(), now) =>
                    {
                        files.push((index, md.len()))
                    }
                    _ => goes_whole = false,
                }
            }
        }
        if goes_whole && !(files.is_empty() && inner.is_empty()) {
            files.extend(inner.into_iter().flat_map(|folder| folder.files));
            Some(files)
        } else {
            whole.extend(inner);
            None
        }
    }

    /// The run, in scan order: each whole folder where its first file was,
    /// every other scanned file on its own.
    fn items(&self, cancellation: &Cancellation) -> Vec<TrashItem> {
        // The topmost candidates: those whose parent is no candidate, i.e.
        // the walk root or above it.
        let mut tops: Vec<&PathBuf> = self
            .folders
            .values()
            .filter(|dir| {
                dir.parent()
                    .is_none_or(|parent| !self.folders.contains_key(&folded(parent)))
            })
            .collect();
        tops.sort();
        let mut whole: Vec<WholeFolder> = Vec::new();
        for top in tops {
            if cancellation.is_cancelled() {
                break;
            }
            if let Some(files) = self.assess(top, 0, &mut whole) {
                whole.push(WholeFolder {
                    path: top.clone(),
                    files,
                });
            }
        }

        let mut owner: Vec<Option<usize>> = vec![None; self.paths.len()];
        for (n, folder) in whole.iter().enumerate() {
            for &(index, _) in &folder.files {
                owner[index] = Some(n);
            }
        }
        let mut whole: Vec<Option<WholeFolder>> = whole.into_iter().map(Some).collect();
        let mut items = Vec::with_capacity(self.paths.len());
        for (index, owner) in owner.into_iter().enumerate() {
            match owner {
                None => items.push(TrashItem::File(index)),
                Some(n) => {
                    if let Some(folder) = whole[n].take() {
                        items.push(TrashItem::Folder(folder));
                    }
                }
            }
        }
        items
    }
}

/// A path's case-folded slash form: the key `parent_folders` files folders
/// under.
fn folded(path: &Path) -> String {
    to_slash(&path.to_string_lossy()).to_lowercase()
}

/// The second check of a whole folder, right before the shell call: opened on
/// itself, a real directory, not a reparse point; every folder from the
/// profile down to its parent held (`pins`), and the folder still where they
/// lead; no reparse point on the way the scan spelled it; and, read again
/// while the open handle keeps it in place, still whole. Answers where it
/// really is, and its files as they are now. The handle is closed on return:
/// the shell moves the folder by renaming it.
fn whole_under_pins(
    dir: &Path,
    plan: &TrashPlan,
    pins: &mut Pins,
    profile_canon: &Path,
) -> Result<(PathBuf, Vec<(usize, u64)>), String> {
    use std::os::windows::fs::OpenOptionsExt;
    if !every_name_reopens_as_itself(dir) {
        return Err(
            "a name in the path ends in a dot or a space, or is not valid Unicode".to_string(),
        );
    }
    let handle = std::fs::OpenOptions::new()
        .access_mode(FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE)
        .share_mode(FILE_SHARE_READ_WRITE)
        .custom_flags(OPEN_THE_ENTRY_ITSELF)
        .open(dir)
        .map_err(|e| e.to_string())?;
    let md = handle.metadata().map_err(|e| e.to_string())?;
    if is_reparse_point(&md) {
        return Err("the path has become a reparse point".to_string());
    }
    if !md.is_dir() {
        return Err("the path is no longer a folder".to_string());
    }
    let real = final_path(&handle).map_err(|e| e.to_string())?;
    pins.hold(&real, profile_canon)?;
    if final_path(&handle).map_err(|e| e.to_string())? != real {
        return Err("the path has moved since it was checked".to_string());
    }
    if has_reparse_ancestor(dir, profile_canon) {
        return Err("the path has a reparse ancestor".to_string());
    }
    let files = plan
        .assess(dir, 0, &mut Vec::new())
        .ok_or_else(|| "the folder no longer holds only approved files".to_string())?;
    drop(handle);
    Ok((real, files))
}

/// Hands a batch of whole folders to the recycle bin. Answers the files of
/// those that did not go — refused by their second check, or left in place by
/// a failed call — which then take the file-by-file path, guard included.
///
/// The pins are held from the checks until the call returns. A folder moves
/// in one rename, so after a failed call each one is either gone, and
/// credited with the files its check found, or untouched.
fn send_folders_to_trash(
    batch: Vec<WholeFolder>,
    plan: &TrashPlan,
    trash: TrashDelete,
    report: &mut CleanReport,
    deleted_paths: &mut Vec<String>,
    profile_canon: &Path,
    cancellation: &Cancellation,
) -> Vec<usize> {
    let mut back: Vec<usize> = Vec::new();
    if cancellation.is_cancelled() {
        report.cancelled = true;
        return back;
    }
    // Dropped when this function returns, after the call.
    let mut pins = Pins::default();
    let mut ready: Vec<(PathBuf, WholeFolder)> = Vec::with_capacity(batch.len());
    for folder in batch {
        match whole_under_pins(&folder.path, plan, &mut pins, profile_canon) {
            Ok((real, files)) => ready.push((
                real,
                WholeFolder {
                    path: folder.path,
                    files,
                },
            )),
            Err(_) => back.extend(folder.files.iter().map(|&(index, _)| index)),
        }
    }
    if ready.is_empty() {
        return back;
    }
    let paths: Vec<PathBuf> = ready.iter().map(|(real, _)| real.clone()).collect();
    let moved = trash(&paths).is_ok();
    for (real, folder) in ready {
        let gone = moved
            || std::fs::symlink_metadata(&real)
                .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound);
        if gone {
            report.deleted += folder.files.len() as u64;
            report.recycled_bytes += folder.files.iter().map(|(_, size)| size).sum::<u64>();
            // The sweep tries the parents of what went, as for a file.
            deleted_paths.push(folder.path.to_string_lossy().into_owned());
        } else {
            back.extend(folder.files.iter().map(|&(index, _)| index));
        }
    }
    report.cancelled |= cancellation.is_cancelled();
    back
}

/// `Trash` mode: the whole folders of the run (`WholeFolder`) and the other
/// files, in scan order, handed to the shell in batches. Files are batched by
/// `TRASH_BATCH`; folders until they hold that many files, so that the
/// progress still moves as often. A folder that does not go whole gives its
/// files back to the queue, to go one by one.
#[allow(clippy::too_many_arguments)]
fn clean_into_trash(
    plan: &TrashPlan,
    trash: TrashDelete,
    tick: CleanTick,
    report: &mut CleanReport,
    deleted_paths: &mut Vec<String>,
    profile_canon: &Path,
    min_age_hours: u32,
    cancellation: &Cancellation,
) {
    let mut queue: std::collections::VecDeque<TrashItem> = plan.items(cancellation).into();
    let mut files: Vec<Approved> = Vec::new();
    let mut folders: Vec<WholeFolder> = Vec::new();
    let mut weight = 0usize;
    loop {
        let flush_folders = match queue.pop_front() {
            Some(_) if cancellation.is_cancelled() => {
                report.cancelled = true;
                break;
            }
            Some(TrashItem::File(index)) => {
                let path = &plan.paths[index];
                let file = match deletable_path(path, profile_canon, min_age_hours) {
                    Ok(file) => file,
                    Err(reason) => {
                        report.skipped.push(SkippedItem::new(path.clone(), reason));
                        continue;
                    }
                };
                if cancellation.is_cancelled() {
                    report.cancelled = true;
                    break;
                }
                // Closed before the batch can reach the shell, which needs
                // delete access; `send_to_trash` checks the path again under
                // its pins, right before the shell call.
                let (real, size) = file.close();
                files.push((real, size, path.clone()));
                if files.len() == TRASH_BATCH {
                    send_to_trash(
                        &files,
                        trash,
                        report,
                        deleted_paths,
                        profile_canon,
                        min_age_hours,
                        cancellation,
                    );
                    files.clear();
                    tick(report.deleted, report.freed_bytes + report.recycled_bytes);
                }
                false
            }
            Some(TrashItem::Folder(folder)) => {
                weight += folder.files.len();
                folders.push(folder);
                weight >= TRASH_BATCH || folders.len() == TRASH_BATCH
            }
            // Everything planned has been looked at. What still waits goes
            // now, folders first: one that cannot go whole refills the queue.
            None if cancellation.is_cancelled() => break,
            None if !folders.is_empty() => true,
            None => {
                if !files.is_empty() {
                    send_to_trash(
                        &files,
                        trash,
                        report,
                        deleted_paths,
                        profile_canon,
                        min_age_hours,
                        cancellation,
                    );
                    tick(report.deleted, report.freed_bytes + report.recycled_bytes);
                }
                break;
            }
        };
        if flush_folders {
            let back = send_folders_to_trash(
                std::mem::take(&mut folders),
                plan,
                trash,
                report,
                deleted_paths,
                profile_canon,
                cancellation,
            );
            weight = 0;
            queue.extend(back.into_iter().map(TrashItem::File));
            tick(report.deleted, report.freed_bytes + report.recycled_bytes);
        }
    }
    report.cancelled |= cancellation.is_cancelled();
}

/// Resolves `Auto` from the rule risk. Never returns `Auto`.
pub fn effective_mode(mode: CleanMode, risk: Risk) -> CleanMode {
    match mode {
        CleanMode::Auto => match risk {
            Risk::Low => CleanMode::Permanent,
            Risk::Medium => CleanMode::Trash,
        },
        other => other,
    }
}

// Access rights and flags for the handles below (`winnt.h`, `winbase.h`).
const DELETE: u32 = 0x0001_0000;
const SYNCHRONIZE: u32 = 0x0010_0000;
const FILE_TRAVERSE: u32 = 0x0020;
const FILE_READ_ATTRIBUTES: u32 = 0x0080;
/// Read and write sharing, never delete: while one of these handles is open,
/// nobody else can open the same entry to rename or delete it.
const FILE_SHARE_READ_WRITE: u32 = 0x0001 | 0x0002;
/// Open the entry itself, never what a reparse point on it leads to, and
/// accept a directory so that it can be refused by its attributes rather than
/// by an access error.
const OPEN_THE_ENTRY_ITSELF: u32 = 0x0020_0000 /* FILE_FLAG_OPEN_REPARSE_POINT */
    | 0x0200_0000 /* FILE_FLAG_BACKUP_SEMANTICS */;

/// A path `deletable_path` approved, still open. Every check read this handle,
/// opened on the path's last name itself, and `delete` acts on it: nothing can
/// take the file's place between the checks and the deletion, and the handle
/// shares no delete access, so nobody can rename the file away meanwhile.
#[derive(Debug)]
struct Deletable {
    file: std::fs::File,
    /// Where the opened file really is, verbatim `\\?\` form.
    real: PathBuf,
    size: u64,
}

impl Deletable {
    /// Closes the handle and keeps what the checks found: the canonical path
    /// and the size. For `Trash` mode, whose shell call opens the file itself
    /// and must not meet this handle, which shares no delete access.
    fn close(self) -> (PathBuf, u64) {
        let Deletable { file, real, size } = self;
        drop(file);
        (real, size)
    }

    /// Deletes the file through its handle: the name goes at once, as
    /// `std::fs::remove_file` does it (read-only files included).
    fn delete(self) -> std::io::Result<()> {
        use windows::Win32::Storage::FileSystem::{
            FILE_DISPOSITION_FLAG_DELETE, FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE,
            FILE_DISPOSITION_FLAG_POSIX_SEMANTICS,
        };
        delete_through(
            &self.file,
            FILE_DISPOSITION_FLAG_DELETE.0
                | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS.0
                | FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE.0,
        )
    }
}

/// Marks the entry open in `file` for deletion with `flags`
/// (`FILE_DISPOSITION_INFO_EX`), or, where the file system has no such call
/// (FAT32, exFAT), with the classic delete-on-close, which takes effect when
/// the handle closes. A directory that is not empty is refused by both.
fn delete_through(file: &std::fs::File, flags: u32) -> std::io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{
        FileDispositionInfo, FileDispositionInfoEx, SetFileInformationByHandle,
        FILE_DISPOSITION_INFO, FILE_DISPOSITION_INFO_EX, FILE_DISPOSITION_INFO_EX_FLAGS,
    };
    let handle = HANDLE(file.as_raw_handle());
    let extended = FILE_DISPOSITION_INFO_EX {
        Flags: FILE_DISPOSITION_INFO_EX_FLAGS(flags),
    };
    let classic = FILE_DISPOSITION_INFO { DeleteFile: true };
    // SAFETY: each buffer is the structure its class names, passed with its
    // own size; the handle stays open for both calls because `file` outlives
    // them.
    unsafe {
        SetFileInformationByHandle(
            handle,
            FileDispositionInfoEx,
            &extended as *const _ as *const std::ffi::c_void,
            std::mem::size_of::<FILE_DISPOSITION_INFO_EX>() as u32,
        )
        .or_else(|_| {
            SetFileInformationByHandle(
                handle,
                FileDispositionInfo,
                &classic as *const _ as *const std::ffi::c_void,
                std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
            )
        })
    }
    .map_err(io_error)
}

/// A Win32 failure as the `std::io::Error` the rest of this file reads: an
/// `HRESULT_FROM_WIN32` becomes its `(os error N)`, which `skip_code` maps.
/// (`windows`' own conversion keeps the whole HRESULT as the error number.)
fn io_error(error: windows::core::Error) -> std::io::Error {
    let code = error.code().0 as u32;
    if code >> 16 == 0x8007 {
        std::io::Error::from_raw_os_error((code & 0xFFFF) as i32)
    } else {
        std::io::Error::other(error)
    }
}

/// Where the entry open in `file` really is, in the form `std::fs::canonicalize`
/// returns (`GetFinalPathNameByHandleW`, normalized, DOS volume name), so it
/// compares with the canonical profile.
fn final_path(file: &std::fs::File) -> std::io::Result<PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{
        GetFinalPathNameByHandleW, FILE_NAME_NORMALIZED, GETFINALPATHNAMEBYHANDLE_FLAGS,
        VOLUME_NAME_DOS,
    };
    let handle = HANDLE(file.as_raw_handle());
    let flags = GETFINALPATHNAMEBYHANDLE_FLAGS(FILE_NAME_NORMALIZED.0 | VOLUME_NAME_DOS.0);
    let mut buffer = vec![0u16; 512];
    loop {
        // SAFETY: the handle stays open while `file` lives, and the buffer is
        // a live slice whose length the wrapper passes with it.
        let written = unsafe { GetFinalPathNameByHandleW(handle, &mut buffer, flags) } as usize;
        if written == 0 {
            return Err(std::io::Error::last_os_error());
        }
        if written < buffer.len() {
            buffer.truncate(written);
            return Ok(PathBuf::from(std::ffi::OsString::from_wide(&buffer)));
        }
        // Too small: `written` is the size needed, terminating null included.
        buffer.resize(written, 0);
    }
}

/// Last check before deleting: immediate as the re-scan is, a process running
/// under the same account can replace a name between the walk's `metadata()`
/// and the delete call. The path is therefore opened on its last name itself
/// (`FILE_FLAG_OPEN_REPARSE_POINT`), with delete access and no delete sharing,
/// and every check reads that handle: a regular file, not a reparse point,
/// whose real location — wherever the folders above led the open — stays
/// under the profile, with no reparse point among its lexical ancestors, and
/// old enough for the rule. `Deletable::delete` then deletes through the same
/// handle, so the file deleted is the file checked.
///
/// `real` is the canonical path, verbatim `\\?\` prefix included: the shell
/// accepts that form, and nothing is displayed from it (`skipped` entries
/// carry the scanned path).
fn deletable_path(
    path: &str,
    profile_canon: &Path,
    min_age_hours: u32,
) -> Result<Deletable, String> {
    let (file, md) = open_regular_file(path)?;
    let real = final_path(&file).map_err(|e| e.to_string())?;
    if !real.starts_with(profile_canon) {
        return Err("the path is outside the user profile at deletion time".to_string());
    }
    if has_reparse_ancestor(Path::new(path), profile_canon) {
        return Err("the path has a reparse ancestor".to_string());
    }
    old_enough(&md, min_age_hours)?;
    Ok(Deletable {
        file,
        real,
        size: md.len(),
    })
}

/// The second check of a path `deletable_path` approved, made by
/// `send_to_trash` right before the shell call, once `Pins::hold` holds every
/// folder from the profile down to its parent: a regular file, old enough,
/// still at `real`. The walk up its ancestors is not made again — the pins
/// have just proved each of those folders a real directory, no reparse point,
/// at its canonical path, and they keep it so — which halves what the guard
/// costs a file in `Trash` mode.
fn deletable_under_pins(real: &Path, min_age_hours: u32) -> Result<Deletable, String> {
    let (file, md) = open_regular_file(&real.to_string_lossy())?;
    if final_path(&file).map_err(|e| e.to_string())? != real {
        return Err("the path has moved since it was checked".to_string());
    }
    old_enough(&md, min_age_hours)?;
    Ok(Deletable {
        file,
        real: real.to_path_buf(),
        size: md.len(),
    })
}

/// Opens `path` on its last name itself, with delete access and no delete
/// sharing, and refuses anything but a regular file.
fn open_regular_file(path: &str) -> Result<(std::fs::File, std::fs::Metadata), String> {
    use std::os::windows::fs::OpenOptionsExt;
    // Opening reads the path through Win32, which strips a trailing dot or
    // space from each name: `keep.\a.txt` would be checked, and deleted, as
    // `keep\a.txt` — a file the exclusions spared under its own name
    // (`scan::reopens_as_itself`).
    if !every_name_reopens_as_itself(Path::new(path)) {
        return Err(
            "a name in the path ends in a dot or a space, or is not valid Unicode".to_string(),
        );
    }
    let file = std::fs::OpenOptions::new()
        .access_mode(DELETE | FILE_READ_ATTRIBUTES | SYNCHRONIZE)
        .share_mode(FILE_SHARE_READ_WRITE)
        .custom_flags(OPEN_THE_ENTRY_ITSELF)
        .open(path)
        .map_err(|e| e.to_string())?;
    let md = file.metadata().map_err(|e| e.to_string())?;
    if is_reparse_point(&md) {
        return Err("the path has become a reparse point".to_string());
    }
    if !md.is_file() {
        return Err("the path is no longer a regular file".to_string());
    }
    Ok((file, md))
}

fn every_name_reopens_as_itself(path: &Path) -> bool {
    path.components().all(|c| match c {
        std::path::Component::Normal(name) => reopens_as_itself(name),
        _ => true,
    })
}

fn old_enough(md: &std::fs::Metadata, min_age_hours: u32) -> Result<(), String> {
    if meets_min_age(
        min_age_hours,
        md.modified().ok(),
        std::time::SystemTime::now(),
    ) {
        Ok(())
    } else {
        Err(RETAINED.to_string())
    }
}

const RETAINED: &str =
    "the file is retained because its modification time is recent, unknown or in the future";

/// The folders between the profile and the files of one `Trash` batch, held
/// open while the shell has the batch.
///
/// Each is opened on itself, with traverse access and no delete sharing — the
/// same handle a process's current directory holds — so while it is open
/// nobody can rename it, delete it or put a junction in its place, while the
/// files inside stay free to move to the bin. They are opened from the profile
/// down, each one after its parent is held, and each must be a directory with
/// no reparse point, still at the canonical path expected: the canonical path
/// of a file below them then names, until the batch is over, a file in those
/// very folders.
#[derive(Default)]
struct Pins(HashMap<PathBuf, std::fs::File>);

impl Pins {
    /// Holds every folder from `profile_canon` down to the parent of `real`, a
    /// canonical path below it.
    fn hold(&mut self, real: &Path, profile_canon: &Path) -> Result<(), String> {
        let below = real
            .parent()
            .and_then(|parent| parent.strip_prefix(profile_canon).ok())
            .ok_or_else(|| "the path is outside the user profile at deletion time".to_string())?;
        let mut folder = profile_canon.to_path_buf();
        self.pin(&folder)?;
        for name in below.components() {
            folder.push(name);
            self.pin(&folder)?;
        }
        Ok(())
    }

    fn pin(&mut self, folder: &Path) -> Result<(), String> {
        use std::os::windows::fs::OpenOptionsExt;
        if self.0.contains_key(folder) {
            return Ok(());
        }
        let handle = std::fs::OpenOptions::new()
            .access_mode(FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE)
            .share_mode(FILE_SHARE_READ_WRITE)
            .custom_flags(OPEN_THE_ENTRY_ITSELF)
            .open(folder)
            .map_err(|e| e.to_string())?;
        let md = handle.metadata().map_err(|e| e.to_string())?;
        if is_reparse_point(&md) {
            return Err("the path has a reparse ancestor".to_string());
        }
        if !md.is_dir() || final_path(&handle).map_err(|e| e.to_string())? != folder {
            return Err("a folder above the path has moved since it was checked".to_string());
        }
        self.0.insert(folder.to_path_buf(), handle);
        Ok(())
    }
}

/// Deletes `dir` if it is an empty, real directory below the profile, through
/// a handle opened on the directory itself: what is checked is what goes.
/// `Err` for anything else, a directory that is not empty included.
fn remove_empty_directory(dir: &Path, profile_canon: &Path) -> std::io::Result<()> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows::Win32::Storage::FileSystem::{
        FILE_DISPOSITION_FLAG_DELETE, FILE_DISPOSITION_FLAG_POSIX_SEMANTICS,
    };
    let refused = || std::io::Error::other("not an empty real directory below the profile");
    let handle = std::fs::OpenOptions::new()
        .access_mode(DELETE | FILE_READ_ATTRIBUTES | SYNCHRONIZE)
        .share_mode(FILE_SHARE_READ_WRITE)
        .custom_flags(OPEN_THE_ENTRY_ITSELF)
        .open(dir)?;
    let md = handle.metadata()?;
    if !md.is_dir() || is_reparse_point(&md) {
        return Err(refused());
    }
    let real = final_path(&handle)?;
    if real == profile_canon || !real.starts_with(profile_canon) {
        return Err(refused());
    }
    delete_through(
        &handle,
        FILE_DISPOSITION_FLAG_DELETE.0 | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS.0,
    )
}

/// The walk roots of a rule as case-folded `root/` prefixes: a folder the
/// sweep may try lies strictly below one.
fn sweep_roots(patterns: &[String], cancellation: &Cancellation) -> Vec<String> {
    walk_roots_cancellable(patterns, cancellation)
        .into_iter()
        .map(|root| format!("{}/", root.path.to_lowercase()))
        .collect()
}

/// The parents of `paths` strictly below the walk root that reached each,
/// keyed on their case-folded slash form and holding the folder as walked:
/// one spelling per folder, whatever spelling each file was reached under.
fn parent_folders(paths: &[String], roots: &[String]) -> HashMap<String, PathBuf> {
    let mut folders: HashMap<String, PathBuf> = HashMap::new();
    for path in paths {
        let folded = to_slash(path).to_lowercase();
        let Some(root) = roots.iter().find(|root| folded.starts_with(root.as_str())) else {
            continue;
        };
        let mut dir = Path::new(path).parent();
        while let Some(current) = dir {
            let key = to_slash(&current.to_string_lossy()).to_lowercase();
            // At the root, or already reached from another file with all its
            // ancestors.
            if !key.starts_with(root.as_str()) || folders.contains_key(&key) {
                break;
            }
            folders.insert(key, current.to_path_buf());
            dir = current.parent();
        }
    }
    folders
}

/// The folders the rule's age guard lets the sweep remove, read before the run
/// deletes anything: deleting a file restamps its folder, so read afterwards
/// every folder the run emptied would look new. Among the parents of the
/// listed files, those whose own modification time was old enough (keys of
/// `parent_folders`); `None` when the rule has no age guard.
fn folders_old_enough(
    paths: &[String],
    roots: &[String],
    min_age_hours: u32,
) -> Option<HashSet<String>> {
    if min_age_hours == 0 {
        return None;
    }
    let now = std::time::SystemTime::now();
    Some(
        parent_folders(paths, roots)
            .into_iter()
            .filter(|(_, dir)| {
                let modified = std::fs::symlink_metadata(dir)
                    .ok()
                    .and_then(|md| md.modified().ok());
                meets_min_age(min_age_hours, modified, now)
            })
            .map(|(key, _)| key)
            .collect(),
    )
}

/// Removes the directories this run has just emptied.
///
/// Only the folders that held a file deleted by this run are tried
/// (`deleted`, scanned paths): each parent of such a file, up to but never
/// including the walk root that reached it (`roots`, from `sweep_roots`),
/// deepest first so that a folder emptied by the removal of its last
/// subfolder comes after it. No tree is walked: an empty folder this run did
/// not empty — one an application has just created in `%TEMP%`, say — is
/// never a candidate, and neither is anything inside a reparse point the scan
/// did not enter.
///
/// A candidate must still match the rule patterns (the sweep has the scope of
/// the rule, never wider) and no exclusion: an exclusion is tested against the
/// folder itself as well as against its contents, so a Folder exclusion
/// `dir\**` keeps `dir`. Under an age-gated rule it must be in `old_enough`
/// (`folders_old_enough`, read before the deletions): a folder nothing had
/// touched for the rule's age goes once this run empties it, a fresh one
/// stays. It must be a real directory with no reparse point on it or above
/// it, below the profile, checked and deleted through one handle opened on
/// the folder itself (`remove_empty_directory`): deleting a junction would
/// erase the link. Only an empty directory can be deleted that way, so a
/// folder that is not empty fails the call, which is ignored. An empty
/// directory holds no data, so the pass runs in both deletion modes.
fn remove_emptied_directories(
    deleted: &[String],
    roots: &[String],
    patterns: &[String],
    excludes: &[String],
    profile_canon: &Path,
    old_enough: Option<&HashSet<String>>,
    cancellation: &Cancellation,
) -> Result<(), RuleError> {
    if deleted.is_empty() {
        return Ok(());
    }
    let include = build_set(patterns)?;
    let exclude = build_set(excludes)?;
    let mut candidates: Vec<(String, PathBuf)> =
        parent_folders(deleted, roots).into_iter().collect();
    candidates.sort_by_key(|(key, _)| std::cmp::Reverse(key.matches('/').count()));

    for (key, dir) in candidates {
        if cancellation.is_cancelled() {
            break;
        }
        if old_enough.is_some_and(|old| !old.contains(&key)) {
            continue;
        }
        let slash = to_slash(&dir.to_string_lossy());
        if !include.is_match(&slash)
            || exclude.is_match(&slash)
            || exclude.is_match(format!("{slash}/"))
        {
            continue;
        }
        if has_reparse_ancestor(&dir, profile_canon) {
            continue;
        }
        let _ = remove_empty_directory(&dir, profile_canon);
    }
    Ok(())
}

pub fn clean_rule_with_api(
    rule: &Rule,
    mode: CleanMode,
    lookup: EnvLookup,
    recycle_query: RecycleQuery,
    recycle_empty: RecycleEmpty,
    tick: CleanTick,
) -> Result<CleanReport, RuleError> {
    clean_rule_with_trash(
        rule,
        mode,
        lookup,
        recycle_query,
        recycle_empty,
        &trash_delete,
        tick,
    )
}

/// Same as `clean_rule_with_api`, with the move-to-recycle-bin call injected
/// too. Only the safety harness passes anything but `trash_delete`.
pub fn clean_rule_with_trash(
    rule: &Rule,
    mode: CleanMode,
    lookup: EnvLookup,
    recycle_query: RecycleQuery,
    recycle_empty: RecycleEmpty,
    trash: TrashDelete,
    tick: CleanTick,
) -> Result<CleanReport, RuleError> {
    clean_rule_with_trash_cancellable(
        rule,
        mode,
        lookup,
        recycle_query,
        recycle_empty,
        trash,
        tick,
        &Cancellation::default(),
    )
}

/// The shell call already in flight cannot be interrupted. Cancellation is
/// observed before each file/batch and again as soon as that call returns.
#[allow(clippy::too_many_arguments)]
pub fn clean_rule_with_trash_cancellable(
    rule: &Rule,
    mode: CleanMode,
    lookup: EnvLookup,
    recycle_query: RecycleQuery,
    recycle_empty: RecycleEmpty,
    trash: TrashDelete,
    tick: CleanTick,
    cancellation: &Cancellation,
) -> Result<CleanReport, RuleError> {
    // Internal re-scan just before deleting: the front end never sent a path,
    // and the state of the disk may have changed since the scan.
    let scan = match scan_rule_cancellable(rule, lookup, recycle_query, cancellation) {
        Ok(scan) => scan,
        Err(RuleError::Cancelled) => {
            return Ok(CleanReport {
                cancelled: true,
                ..CleanReport::default()
            })
        }
        Err(error) => return Err(error),
    };
    if cancellation.is_cancelled() {
        return Ok(CleanReport {
            cancelled: true,
            ..CleanReport::default()
        });
    }

    if rule.kind == RuleKind::RecycleBin {
        if let Err(reason) = recycle_empty() {
            return Ok(CleanReport {
                skipped: vec![SkippedItem::new(rule.label.clone(), reason)],
                cancelled: cancellation.is_cancelled(),
                ..CleanReport::default()
            });
        }
        // Emptying can succeed and leave items behind (one in use, one it may
        // not delete): what went is the difference between the bin measured
        // before (the re-scan above) and measured again now. The measure is
        // taken even after a cancellation, since the emptying is done.
        let mut report = CleanReport {
            cancelled: cancellation.is_cancelled(),
            ..CleanReport::default()
        };
        match recycle_query() {
            Ok((items, bytes)) => {
                report.deleted = scan.file_count.saturating_sub(items);
                report.freed_bytes = scan.total_bytes.saturating_sub(bytes);
                if items > 0 {
                    report.skipped.push(SkippedItem::new(
                        rule.label.clone(),
                        format!(
                            "{items} item(s), {bytes} bytes, still in the Recycle Bin after emptying it"
                        ),
                    ));
                }
            }
            // Emptied by the shell's own account, and not measurable again:
            // what it was asked to empty is all there is to report.
            Err(_) => {
                report.deleted = scan.file_count;
                report.freed_bytes = scan.total_bytes;
            }
        }
        return Ok(report);
    }

    let target = effective_mode(mode, rule.risk);
    let profile_canon = canonical_profile_with(lookup)?;
    let patterns = crate::rules::resolved_paths_with(rule, lookup)?;
    let excludes = crate::rules::resolved_excludes_with(rule, lookup)?;
    let mut report = CleanReport::default();
    // Scanned paths of what this run removed — files, and the whole folders
    // of `Trash` mode: the sweep tries only the folders they leave, and judges
    // their age as it was before this point.
    let mut deleted_paths: Vec<String> = Vec::new();
    let roots = sweep_roots(&patterns, cancellation);
    let old_enough = folders_old_enough(&scan.paths, &roots, rule.min_age_hours);

    match target {
        CleanMode::Permanent => {
            for path in &scan.paths {
                if cancellation.is_cancelled() {
                    report.cancelled = true;
                    break;
                }
                let file = match deletable_path(path, &profile_canon, rule.min_age_hours) {
                    Ok(file) => file,
                    Err(reason) => {
                        report.skipped.push(SkippedItem::new(path.clone(), reason));
                        continue;
                    }
                };
                if cancellation.is_cancelled() {
                    report.cancelled = true;
                    break;
                }
                let size = file.size;
                match file.delete() {
                    Ok(()) => {
                        report.deleted += 1;
                        report.freed_bytes += size;
                        deleted_paths.push(path.clone());
                    }
                    Err(e) => report
                        .skipped
                        .push(SkippedItem::new(path.clone(), e.to_string())),
                }
                tick(report.deleted, report.freed_bytes);
            }
        }
        CleanMode::Trash => {
            let include = build_set(&patterns)?;
            let exclude = build_set(&excludes)?;
            let plan = TrashPlan::new(
                &scan.paths,
                &roots,
                &include,
                &exclude,
                old_enough.as_ref(),
                rule.min_age_hours,
            );
            clean_into_trash(
                &plan,
                trash,
                tick,
                &mut report,
                &mut deleted_paths,
                &profile_canon,
                rule.min_age_hours,
                cancellation,
            );
        }
        CleanMode::Auto => unreachable!("effective_mode never returns Auto"),
    }
    report.cancelled |= cancellation.is_cancelled();

    if !report.cancelled {
        remove_emptied_directories(
            &deleted_paths,
            &roots,
            &patterns,
            &excludes,
            &profile_canon,
            old_enough.as_ref(),
            cancellation,
        )?;
    }
    report.cancelled |= cancellation.is_cancelled();
    Ok(report)
}

/// The real Recycle Bin query, through the Analyze's cache
/// (`recycle_cache.rs`). Each call takes a fresh fingerprint: the measure
/// before emptying is usually the one the last Analyze stored, while the one
/// after it, the bin's folders restamped by the emptying, reaches the shell.
fn cached_recycle_query() -> Result<(u64, u64), String> {
    crate::recycle_cache::CachedRecycle::new().query(&query_recycle_bin)
}

pub fn clean_rule_cancellable(
    rule: &Rule,
    mode: CleanMode,
    tick: CleanTick,
    cancellation: &Cancellation,
) -> Result<CleanReport, RuleError> {
    clean_rule_with_trash_cancellable(
        rule,
        mode,
        &system_env,
        &cached_recycle_query,
        &empty_recycle_bin,
        &trash_delete,
        tick,
        cancellation,
    )
}

pub fn clean_rule(rule: &Rule, mode: CleanMode, tick: CleanTick) -> Result<CleanReport, RuleError> {
    clean_rule_with_api(
        rule,
        mode,
        &system_env,
        &cached_recycle_query,
        &empty_recycle_bin,
        tick,
    )
}

/// Empties the recycle bin of every volume, without confirmation, progress bar
/// or sound. Irreversible: only called by the `windows.recycle-bin` rule.
pub fn empty_recycle_bin() -> Result<(), String> {
    use windows::core::PCWSTR;
    use windows::Win32::UI::Shell::{
        SHEmptyRecycleBinW, SHERB_NOCONFIRMATION, SHERB_NOPROGRESSUI, SHERB_NOSOUND,
    };

    let flags = SHERB_NOCONFIRMATION | SHERB_NOPROGRESSUI | SHERB_NOSOUND;
    unsafe { SHEmptyRecycleBinW(None, PCWSTR::null(), flags) }
        .map_err(|e| format!("SHEmptyRecycleBinW failed: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rules::{Risk, Rule, RuleKind};
    use crate::scan::scan_rule_with_api;
    use std::fs;
    use std::fs::OpenOptions;
    use std::path::Path;
    use tempfile::TempDir;

    fn fake_profile() -> TempDir {
        let dir = TempDir::new().unwrap();
        let temp = dir.path().join("AppData").join("Local").join("Temp");
        fs::create_dir_all(temp.join("sub")).unwrap();
        fs::write(temp.join("a.txt"), b"aaa").unwrap();
        fs::write(temp.join("sub").join("b.txt"), b"bbbbb").unwrap();
        dir
    }

    fn lookup_for(root: &Path) -> impl Fn(&str) -> Option<String> + '_ {
        let root = root.to_string_lossy().to_string();
        move |name: &str| match name {
            "USERPROFILE" => Some(root.clone()),
            "TEMP" => Some(format!(r"{root}\AppData\Local\Temp")),
            "LOCALAPPDATA" => Some(format!(r"{root}\AppData\Local")),
            "APPDATA" => Some(format!(r"{root}\AppData\Roaming")),
            _ => None,
        }
    }

    fn temp_rule(risk: Risk) -> Rule {
        Rule {
            id: "windows.temp".into(),
            category: "System".into(),
            label: "Temporary files".into(),
            paths: vec![r"%TEMP%\**\*".into()],
            exclude: vec![],
            min_age_hours: 0,
            risk,
            kind: RuleKind::Files,
            default_checked: true,
            note: None,
            label_fr: None,
            description_fr: None,
            category_fr: None,
            unavailable_reason: None,
        }
    }

    fn recycle_bin_rule() -> Rule {
        Rule {
            id: "windows.recycle-bin".into(),
            category: "System".into(),
            label: "Recycle Bin".into(),
            paths: vec![],
            exclude: vec![],
            min_age_hours: 0,
            risk: Risk::Low,
            kind: RuleKind::RecycleBin,
            default_checked: false,
            note: None,
            label_fr: None,
            description_fr: None,
            category_fr: None,
            unavailable_reason: None,
        }
    }

    /// A Recycle Bin measured at `before` until it is emptied, and at `after`
    /// once it has been.
    struct FakeBin {
        emptied: std::cell::Cell<bool>,
        before: (u64, u64),
        after: (u64, u64),
    }

    impl FakeBin {
        fn new(before: (u64, u64), after: (u64, u64)) -> Self {
            Self {
                emptied: std::cell::Cell::new(false),
                before,
                after,
            }
        }

        fn query(&self) -> Result<(u64, u64), String> {
            Ok(if self.emptied.get() {
                self.after
            } else {
                self.before
            })
        }

        fn empty(&self) -> Result<(), String> {
            self.emptied.set(true);
            Ok(())
        }
    }

    fn forbidden_recycle_query() -> Result<(u64, u64), String> {
        panic!("the recycle bin API must not be called for a \"files\" rule");
    }

    fn forbidden_recycle_empty() -> Result<(), String> {
        panic!("the recycle bin API must not be called for a \"files\" rule");
    }

    #[test]
    fn cancellation_stops_permanent_deletion_after_the_current_file() {
        let dir = fake_profile();
        let lookup = lookup_for(dir.path());
        let cancellation = Cancellation::default();
        let report = clean_rule_with_trash_cancellable(
            &temp_rule(Risk::Low),
            CleanMode::Permanent,
            &lookup,
            &forbidden_recycle_query,
            &forbidden_recycle_empty,
            &|_| panic!("permanent cleanup never calls the shell"),
            &mut |_, _| cancellation.cancel(),
            &cancellation,
        )
        .unwrap();
        assert!(report.cancelled);
        assert_eq!(report.deleted, 1);
        assert_eq!(report.freed_bytes, 3);
        assert!(dir.path().join(r"AppData\Local\Temp\sub\b.txt").exists());
    }

    #[test]
    fn cancellation_waits_for_one_shell_batch_and_keeps_remaining_files() {
        let dir = TempDir::new().unwrap();
        temp_files(dir.path(), TRASH_BATCH + 3);
        let lookup = lookup_for(dir.path());
        let cancellation = Cancellation::default();
        let calls = std::cell::Cell::new(0);
        let trash = |paths: &[PathBuf]| {
            calls.set(calls.get() + 1);
            for path in paths {
                fs::remove_file(path).unwrap();
            }
            cancellation.cancel();
            Ok(())
        };
        let report = clean_rule_with_trash_cancellable(
            &temp_rule(Risk::Low),
            CleanMode::Trash,
            &lookup,
            &forbidden_recycle_query,
            &forbidden_recycle_empty,
            &trash,
            &mut |_, _| {},
            &cancellation,
        )
        .unwrap();
        assert!(report.cancelled);
        assert_eq!(calls.get(), 1);
        assert_eq!(report.deleted, TRASH_BATCH as u64);
        assert_eq!(report.recycled_bytes, TRASH_BATCH as u64 * 4);
        assert_eq!(report.freed_bytes, 0);
        assert_eq!(
            fs::read_dir(dir.path().join(r"AppData\Local\Temp"))
                .unwrap()
                .count(),
            3
        );
    }

    #[test]
    fn cancellation_counts_committed_moves_from_a_failed_batch_without_retrying() {
        let dir = TempDir::new().unwrap();
        temp_files(dir.path(), 5);
        let lookup = lookup_for(dir.path());
        let cancellation = Cancellation::default();
        let calls = std::cell::Cell::new(0);
        let trash = |paths: &[PathBuf]| {
            calls.set(calls.get() + 1);
            fs::remove_file(&paths[0]).unwrap();
            fs::remove_file(&paths[1]).unwrap();
            cancellation.cancel();
            Err("batch interrupted".to_string())
        };
        let report = clean_rule_with_trash_cancellable(
            &temp_rule(Risk::Low),
            CleanMode::Trash,
            &lookup,
            &forbidden_recycle_query,
            &forbidden_recycle_empty,
            &trash,
            &mut |_, _| {},
            &cancellation,
        )
        .unwrap();
        assert!(report.cancelled);
        assert_eq!(calls.get(), 1);
        assert_eq!(report.deleted, 2);
        assert_eq!(report.recycled_bytes, 8);
        assert_eq!(
            fs::read_dir(dir.path().join(r"AppData\Local\Temp"))
                .unwrap()
                .count(),
            3
        );
    }

    #[test]
    fn cancellation_during_recycle_measurement_never_empties_it() {
        let cancellation = Cancellation::default();
        let report = clean_rule_with_trash_cancellable(
            &recycle_bin_rule(),
            CleanMode::Permanent,
            &|_| None,
            &|| {
                cancellation.cancel();
                Ok((10, 1024))
            },
            &|| panic!("cancelled measurement must not empty the bin"),
            &|_| panic!("recycle rule never calls trash"),
            &mut |_, _| {},
            &cancellation,
        )
        .unwrap();
        assert!(report.cancelled);
        assert_eq!(report.deleted, 0);
        assert_eq!(report.freed_bytes, 0);
    }

    #[test]
    fn cancellation_during_recycle_empty_keeps_its_completed_result() {
        let cancellation = Cancellation::default();
        let bin = FakeBin::new((10, 1024), (0, 0));
        let report = clean_rule_with_trash_cancellable(
            &recycle_bin_rule(),
            CleanMode::Permanent,
            &|_| None,
            &|| bin.query(),
            &|| {
                cancellation.cancel();
                bin.empty()
            },
            &|_| panic!("recycle rule never calls trash"),
            &mut |_, _| {},
            &cancellation,
        )
        .unwrap();
        assert!(report.cancelled);
        assert_eq!(report.deleted, 10);
        assert_eq!(report.freed_bytes, 1024);
    }

    fn junction(link: &Path, target: &Path) {
        let out = std::process::Command::new("cmd")
            .arg("/C")
            .arg("mklink")
            .arg("/J")
            .arg(link)
            .arg(target)
            .output()
            .expect("mklink could not be started");
        assert!(
            out.status.success(),
            "mklink /J failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }

    #[test]
    fn a_real_file_under_the_profile_is_deletable() {
        let dir = TempDir::new().unwrap();
        let profile = std::fs::canonicalize(dir.path()).unwrap();
        let f = dir.path().join("a.txt");
        fs::write(&f, b"aaa").unwrap();
        let file = deletable_path(&f.to_string_lossy(), &profile, 0).expect("should be deletable");
        assert_eq!(file.size, 3);
        assert!(file.real.starts_with(&profile));
        file.delete().unwrap();
        assert!(!f.exists(), "deleted through its handle");
    }

    /// Win32 strips a trailing dot or space from each name: `keep.\a.txt`
    /// passed every check as `keep\a.txt` and deleted it, though the scan only
    /// spared `keep` by its own name.
    #[test]
    fn a_name_win32_reopens_as_another_is_not_deletable() {
        let dir = TempDir::new().unwrap();
        let profile = std::fs::canonicalize(dir.path()).unwrap();
        fs::create_dir(dir.path().join("keep")).unwrap();
        fs::write(dir.path().join(r"keep\a.txt"), b"keep").unwrap();
        fs::write(dir.path().join("x.txt"), b"xx").unwrap();

        for alias in [r"keep.\a.txt", r"keep \a.txt", "x.txt.", "x.txt "] {
            let path = dir.path().join(alias);
            let err = deletable_path(&path.to_string_lossy(), &profile, 0).unwrap_err();
            assert!(err.contains("ends in a dot or a space"), "{alias}: {err}");
        }
        assert!(dir.path().join(r"keep\a.txt").exists());
        assert!(dir.path().join("x.txt").exists());
    }

    #[test]
    fn a_path_that_became_a_directory_between_scan_and_delete_is_skipped() {
        let dir = TempDir::new().unwrap();
        let profile = std::fs::canonicalize(dir.path()).unwrap();
        let d = dir.path().join("a.txt");
        fs::create_dir(&d).unwrap();
        let err = deletable_path(&d.to_string_lossy(), &profile, 0).unwrap_err();
        assert!(err.contains("regular file"), "reason = {err}");
    }

    #[test]
    fn a_path_that_became_a_junction_between_scan_and_delete_is_skipped() {
        let base = TempDir::new().unwrap();
        let profile_dir = base.path().join("profile");
        let outside = base.path().join("outside");
        fs::create_dir_all(&profile_dir).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("precious.txt"), b"precious").unwrap();
        let profile = std::fs::canonicalize(&profile_dir).unwrap();
        // The name that had been scanned as a file has become a junction.
        let trap = profile_dir.join("a.txt");
        junction(&trap, &outside);

        let err = deletable_path(&trap.to_string_lossy(), &profile, 0).unwrap_err();
        assert!(err.contains("reparse point"), "reason = {err}");
        assert!(outside.join("precious.txt").exists());
    }

    #[test]
    fn a_file_below_an_in_profile_junction_ancestor_is_not_deletable() {
        let base = TempDir::new().unwrap();
        let profile_dir = base.path().join("profile");
        let elsewhere = profile_dir.join("Elsewhere");
        fs::create_dir_all(profile_dir.join("AppData")).unwrap();
        fs::create_dir_all(elsewhere.join("Temp")).unwrap();
        junction(&profile_dir.join("AppData").join("Local"), &elsewhere);
        let f = profile_dir.join(r"AppData\Local\Temp\precious.txt");
        fs::write(&f, b"precious").unwrap();
        let profile = std::fs::canonicalize(&profile_dir).unwrap();

        let err = deletable_path(&f.to_string_lossy(), &profile, 0).unwrap_err();
        assert!(err.contains("reparse"), "reason = {err}");
        assert!(f.exists());
    }

    #[test]
    fn a_file_outside_the_profile_is_not_deletable() {
        let base = TempDir::new().unwrap();
        let profile_dir = base.path().join("profile");
        let outside = base.path().join("outside");
        fs::create_dir_all(&profile_dir).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let f = outside.join("precious.txt");
        fs::write(&f, b"precious").unwrap();
        let profile = std::fs::canonicalize(&profile_dir).unwrap();

        let err = deletable_path(&f.to_string_lossy(), &profile, 0).unwrap_err();
        assert!(err.contains("outside the user profile"), "reason = {err}");
        assert!(f.exists());
    }

    #[test]
    fn auto_becomes_permanent_for_a_low_risk() {
        assert_eq!(
            effective_mode(CleanMode::Auto, Risk::Low),
            CleanMode::Permanent
        );
    }

    #[test]
    fn auto_becomes_trash_for_a_medium_risk() {
        assert_eq!(
            effective_mode(CleanMode::Auto, Risk::Medium),
            CleanMode::Trash
        );
    }

    #[test]
    fn an_explicit_mode_is_not_reinterpreted() {
        assert_eq!(
            effective_mode(CleanMode::Trash, Risk::Low),
            CleanMode::Trash
        );
        assert_eq!(
            effective_mode(CleanMode::Permanent, Risk::Medium),
            CleanMode::Permanent
        );
    }

    #[test]
    fn permanent_deletion_erases_the_files() {
        let dir = fake_profile();
        let lookup = lookup_for(dir.path());
        let rule = temp_rule(Risk::Low);
        let report = clean_rule_with_api(
            &rule,
            CleanMode::Permanent,
            &lookup,
            &forbidden_recycle_query,
            &forbidden_recycle_empty,
            &mut |_, _| {},
        )
        .unwrap();
        assert_eq!(report.deleted, 2);
        assert_eq!(report.freed_bytes, 8);
        assert!(report.skipped.is_empty());
        let temp = dir.path().join("AppData").join("Local").join("Temp");
        assert!(!temp.join("a.txt").exists());
        assert!(!temp.join("sub").join("b.txt").exists());
    }

    #[test]
    fn trash_deletion_erases_the_files_from_the_directory() {
        let dir = fake_profile();
        let lookup = lookup_for(dir.path());
        let rule = temp_rule(Risk::Medium);
        // `clean_rule_with_api` is wired to the real, private `trash_delete`,
        // which reaches the shell and therefore the real Recycle Bin of the
        // volume running the suite. `clean_rule_with_trash` with an injected
        // `remove_file` stand-in (the `trash_mode_hands_the_shell_one_call_per_batch`
        // pattern) proves the same thing — the directory is emptied — without
        // ever touching it.
        let report = clean_rule_with_trash(
            &rule,
            CleanMode::Trash,
            &lookup,
            &forbidden_recycle_query,
            &forbidden_recycle_empty,
            &remove_like_the_shell,
            &mut |_, _| {},
        )
        .unwrap();
        assert_eq!(report.deleted, 2);
        assert_eq!(report.freed_bytes, 0);
        assert_eq!(report.recycled_bytes, 8);
        let temp = dir.path().join("AppData").join("Local").join("Temp");
        assert!(!temp.join("a.txt").exists());
        assert!(!temp.join("sub").exists(), "sub went whole");
    }

    /// The stand-in for the shell that moves each path out of the way for
    /// real: a file is removed, a folder with all it holds.
    fn remove_like_the_shell(paths: &[PathBuf]) -> Result<(), String> {
        paths.iter().try_for_each(|p| {
            if fs::symlink_metadata(p).map_err(|e| e.to_string())?.is_dir() {
                fs::remove_dir_all(p)
            } else {
                fs::remove_file(p)
            }
            .map_err(|e| e.to_string())
        })
    }

    /// Builds `count` files under `%TEMP%`, and answers their total size.
    fn temp_files(dir: &Path, count: usize) -> u64 {
        let temp = dir.join("AppData").join("Local").join("Temp");
        fs::create_dir_all(&temp).unwrap();
        for n in 0..count {
            fs::write(temp.join(format!("f{n:05}.txt")), b"junk").unwrap();
        }
        (count * 4) as u64
    }

    fn age_temp_files(profile: &Path, count: usize) {
        let old = std::time::SystemTime::now() - std::time::Duration::from_secs(48 * 3600);
        for n in 0..count {
            fs::File::options()
                .write(true)
                .open(
                    profile
                        .join(r"AppData\Local\Temp")
                        .join(format!("f{n:05}.txt")),
                )
                .unwrap()
                .set_modified(old)
                .unwrap();
        }
    }

    #[test]
    fn retention_rechecks_files_modified_after_the_clean_rescan_in_both_modes() {
        for (mode, count) in [
            (CleanMode::Permanent, 2),
            (CleanMode::Trash, TRASH_BATCH + 1),
        ] {
            let dir = TempDir::new().unwrap();
            temp_files(dir.path(), count);
            age_temp_files(dir.path(), count);
            let victim = dir
                .path()
                .join(r"AppData\Local\Temp")
                .join(format!("f{:05}.txt", count - 1));
            let lookup = lookup_for(dir.path());
            let mut rule = temp_rule(Risk::Low);
            rule.min_age_hours = 24;
            let initial = scan_rule_with_api(&rule, &lookup, &forbidden_recycle_query).unwrap();
            assert_eq!(initial.file_count, count as u64);
            let mut edited = false;
            let trash = |paths: &[PathBuf]| {
                paths
                    .iter()
                    .try_for_each(|path| fs::remove_file(path).map_err(|error| error.to_string()))
            };
            let report = clean_rule_with_trash(
                &rule,
                mode,
                &lookup,
                &forbidden_recycle_query,
                &forbidden_recycle_empty,
                &trash,
                &mut |_, _| {
                    if !edited {
                        fs::write(&victim, b"active installer data").unwrap();
                        edited = true;
                    }
                },
            )
            .unwrap();
            assert!(edited);
            assert_eq!(report.deleted, (count - 1) as u64, "{mode:?}");
            assert_eq!(fs::read(&victim).unwrap(), b"active installer data");
            assert_eq!(report.skipped.len(), 1);
            assert!(report.skipped[0].reason.contains("retained"));
        }
    }

    #[test]
    fn retention_is_checked_again_before_retrying_a_failed_trash_batch() {
        let dir = TempDir::new().unwrap();
        temp_files(dir.path(), 3);
        age_temp_files(dir.path(), 3);
        let victim = dir.path().join(r"AppData\Local\Temp\f00002.txt");
        let lookup = lookup_for(dir.path());
        let mut rule = temp_rule(Risk::Low);
        rule.min_age_hours = 24;
        let trash = |paths: &[PathBuf]| {
            if paths.len() > 1 {
                fs::write(&victim, b"active installer data").unwrap();
                return Err("batch interrupted".to_string());
            }
            fs::remove_file(&paths[0]).map_err(|error| error.to_string())
        };
        let report = clean_rule_with_trash(
            &rule,
            CleanMode::Trash,
            &lookup,
            &forbidden_recycle_query,
            &forbidden_recycle_empty,
            &trash,
            &mut |_, _| {},
        )
        .unwrap();
        assert_eq!(report.deleted, 2);
        assert_eq!(report.recycled_bytes, 8);
        assert_eq!(fs::read(&victim).unwrap(), b"active installer data");
        assert_eq!(report.skipped.len(), 1);
        assert!(report.skipped[0].reason.contains("retained"));
    }

    /// The item itself: 59,000 files handed over one at a time measured about
    /// 75 files/s. What the rule owes the shell is one call per `TRASH_BATCH`,
    /// and the counts must stay exactly what the per-file loop reported.
    #[test]
    fn trash_mode_hands_the_shell_one_call_per_batch() {
        let dir = TempDir::new().unwrap();
        let bytes = temp_files(dir.path(), 5_000);
        let lookup = lookup_for(dir.path());
        let sizes = std::cell::RefCell::new(Vec::<usize>::new());
        let trash = |paths: &[PathBuf]| {
            sizes.borrow_mut().push(paths.len());
            paths
                .iter()
                .try_for_each(|p| fs::remove_file(p).map_err(|e| e.to_string()))
        };

        let report = clean_rule_with_trash(
            &temp_rule(Risk::Medium),
            CleanMode::Trash,
            &lookup,
            &forbidden_recycle_query,
            &forbidden_recycle_empty,
            &trash,
            &mut |_, _| {},
        )
        .unwrap();

        assert_eq!(report.deleted, 5_000);
        assert_eq!(report.freed_bytes, 0);
        assert_eq!(report.recycled_bytes, bytes);
        assert!(report.skipped.is_empty());
        assert_eq!(
            *sizes.borrow(),
            vec![TRASH_BATCH; 5_000 / TRASH_BATCH],
            "one call per batch of {TRASH_BATCH}, and nothing left over"
        );
    }

    /// A batch that does not divide evenly ends on a short call, not on a
    /// silently dropped remainder.
    #[test]
    fn the_last_batch_carries_whatever_is_left() {
        let dir = TempDir::new().unwrap();
        temp_files(dir.path(), TRASH_BATCH + 3);
        let lookup = lookup_for(dir.path());
        let sizes = std::cell::RefCell::new(Vec::<usize>::new());
        let trash = |paths: &[PathBuf]| {
            sizes.borrow_mut().push(paths.len());
            paths
                .iter()
                .try_for_each(|p| fs::remove_file(p).map_err(|e| e.to_string()))
        };

        let report = clean_rule_with_trash(
            &temp_rule(Risk::Medium),
            CleanMode::Trash,
            &lookup,
            &forbidden_recycle_query,
            &forbidden_recycle_empty,
            &trash,
            &mut |_, _| {},
        )
        .unwrap();

        assert_eq!(report.deleted, (TRASH_BATCH + 3) as u64);
        assert_eq!(*sizes.borrow(), vec![TRASH_BATCH, 3]);
    }

    /// The shell reports a failed batch as one error for the whole lot. Without
    /// the per-file retry, one unusable file would cost the other 499 their
    /// place in `deleted` and name none of them in `skipped`.
    #[test]
    fn a_failed_batch_falls_back_to_one_call_per_file() {
        let dir = TempDir::new().unwrap();
        temp_files(dir.path(), 4);
        let lookup = lookup_for(dir.path());
        let calls = std::cell::RefCell::new(Vec::<usize>::new());
        let trash = |paths: &[PathBuf]| {
            calls.borrow_mut().push(paths.len());
            if paths.len() > 1 {
                return Err("the operation could not be completed".to_string());
            }
            if paths[0].to_string_lossy().contains("f00002") {
                return Err("the file is in use".to_string());
            }
            fs::remove_file(&paths[0]).map_err(|e| e.to_string())
        };

        let report = clean_rule_with_trash(
            &temp_rule(Risk::Medium),
            CleanMode::Trash,
            &lookup,
            &forbidden_recycle_query,
            &forbidden_recycle_empty,
            &trash,
            &mut |_, _| {},
        )
        .unwrap();

        // One failed batch of four, then the four retries.
        assert_eq!(*calls.borrow(), vec![4, 1, 1, 1, 1]);
        assert_eq!(report.deleted, 3);
        assert_eq!(report.freed_bytes, 0);
        assert_eq!(report.recycled_bytes, 12);
        assert_eq!(report.skipped.len(), 1);
        assert!(report.skipped[0].path.ends_with("f00002.txt"));
        assert_eq!(report.skipped[0].reason, "the file is in use");
    }

    /// A batch that failed halfway has still moved some of its files. The retry
    /// cannot find those any more, and calling them "skipped" would claim they
    /// are still on disk.
    #[test]
    fn a_file_the_failed_batch_did_move_is_still_counted_as_deleted() {
        let dir = TempDir::new().unwrap();
        temp_files(dir.path(), 2);
        let lookup = lookup_for(dir.path());
        let trash = |paths: &[PathBuf]| {
            // The shell moved the first file, then gave up on the batch; the
            // per-file retries that follow move nothing at all.
            if paths.len() > 1 {
                let _ = fs::remove_file(&paths[0]);
            }
            Err("the operation could not be completed".to_string())
        };

        let report = clean_rule_with_trash(
            &temp_rule(Risk::Medium),
            CleanMode::Trash,
            &lookup,
            &forbidden_recycle_query,
            &forbidden_recycle_empty,
            &trash,
            &mut |_, _| {},
        )
        .unwrap();

        assert_eq!(report.deleted, 1);
        assert_eq!(report.freed_bytes, 0);
        assert_eq!(report.recycled_bytes, 4);
        assert_eq!(report.skipped.len(), 1);
        assert!(report.skipped[0].path.ends_with("f00001.txt"));
    }

    /// The folders above a `Trash` batch are held from its second check
    /// until the batch and its retries are over: the swap that used to land
    /// a junction under an approved path during a failed batch now fails, and
    /// the folders are free again once the batch is done.
    #[test]
    fn the_folders_above_a_trash_batch_cannot_be_swapped_while_the_shell_has_it() {
        let base = TempDir::new().unwrap();
        let profile = base.path().join("profile");
        let temp = profile.join(r"AppData\Local\Temp");
        let victim_dir = temp.join("sub");
        let moved = profile.join("moved");
        fs::create_dir_all(&victim_dir).unwrap();
        fs::write(temp.join("a.txt"), b"junk").unwrap();
        fs::write(victim_dir.join("b.txt"), b"old junk").unwrap();
        // Excluded, so `sub` cannot go whole and `b.txt` goes on its own.
        fs::write(victim_dir.join("keep.txt"), b"kept").unwrap();
        let lookup = lookup_for(&profile);
        let rule = Rule {
            exclude: vec![r"%TEMP%\sub\keep.txt".into()],
            ..temp_rule(Risk::Medium)
        };
        let calls = std::cell::RefCell::new(Vec::<usize>::new());
        let trash = |paths: &[PathBuf]| {
            calls.borrow_mut().push(paths.len());
            assert!(
                fs::rename(&victim_dir, &moved).is_err(),
                "a folder above the batch was renamed while the shell had it"
            );
            assert!(
                fs::rename(&temp, profile.join(r"AppData\Local\Elsewhere")).is_err(),
                "an ancestor of the batch was renamed while the shell had it"
            );
            if paths.len() > 1 {
                return Err("batch interrupted".to_string());
            }
            fs::remove_file(&paths[0]).map_err(|error| error.to_string())
        };
        let report = clean_rule_with_trash(
            &rule,
            CleanMode::Trash,
            &lookup,
            &forbidden_recycle_query,
            &forbidden_recycle_empty,
            &trash,
            &mut |_, _| {},
        )
        .unwrap();

        assert_eq!(*calls.borrow(), vec![2, 1, 1], "the batch, then each retry");
        assert_eq!(report.deleted, 2, "{:?}", report.skipped);
        assert!(report.skipped.is_empty());
        fs::rename(&temp, profile.join(r"AppData\Local\Elsewhere"))
            .expect("the folders are released once the batch is over");
    }

    /// The residual window `docs/safety-harness.md` used to accept: a path
    /// approved when it joined the batch, whose folder is then swapped for a
    /// junction before the batch reaches the shell. `send_to_trash` checks it
    /// again under its pins and refuses it; the shell never sees it.
    #[test]
    fn a_folder_swapped_after_a_path_joined_its_batch_is_refused_at_the_flush() {
        for target_inside_profile in [false, true] {
            let base = TempDir::new().unwrap();
            let profile_dir = base.path().join("profile");
            let temp = profile_dir.join(r"AppData\Local\Temp");
            let victim_dir = temp.join("sub");
            let target = if target_inside_profile {
                profile_dir.join("precious")
            } else {
                base.path().join("outside")
            };
            fs::create_dir_all(&victim_dir).unwrap();
            fs::create_dir_all(&target).unwrap();
            fs::write(temp.join("a.txt"), b"junk").unwrap();
            fs::write(victim_dir.join("b.txt"), b"old junk").unwrap();
            let sentinel = target.join("b.txt");
            fs::write(&sentinel, b"precious data").unwrap();
            let profile = fs::canonicalize(&profile_dir).unwrap();

            let mut batch: Vec<Approved> = Vec::new();
            for path in [temp.join("a.txt"), victim_dir.join("b.txt")] {
                let path = path.to_string_lossy().into_owned();
                let file = deletable_path(&path, &profile, 0).expect("approved");
                let (real, size) = file.close();
                batch.push((real, size, path));
            }
            // The swap lands between the approval and the flush.
            fs::rename(&victim_dir, profile_dir.join("retained")).unwrap();
            junction(&victim_dir, &target);

            let handed = std::cell::RefCell::new(Vec::<PathBuf>::new());
            let trash = |paths: &[PathBuf]| {
                handed.borrow_mut().extend(paths.iter().cloned());
                paths
                    .iter()
                    .try_for_each(|p| fs::remove_file(p).map_err(|e| e.to_string()))
            };
            let mut report = CleanReport::default();
            let mut deleted = Vec::new();
            send_to_trash(
                &batch,
                &trash,
                &mut report,
                &mut deleted,
                &profile,
                0,
                &Cancellation::default(),
            );

            assert_eq!(fs::read(&sentinel).unwrap(), b"precious data");
            assert_eq!(handed.borrow().len(), 1, "{:?}", handed.borrow());
            assert!(handed.borrow()[0].ends_with("a.txt"));
            assert_eq!(report.deleted, 1);
            assert_eq!(report.skipped.len(), 1);
            assert!(report.skipped[0].path.ends_with(r"sub\b.txt"));
            let reason = &report.skipped[0].reason;
            assert!(
                reason.contains("reparse") || reason.contains("outside the user profile"),
                "{reason}"
            );
        }
    }

    /// The handle `deletable_path` returns shares no delete access: between
    /// the checks and the deletion, nobody can rename the file away and put
    /// something else under its name.
    #[test]
    fn an_approved_file_cannot_be_renamed_before_it_is_deleted() {
        let dir = TempDir::new().unwrap();
        let profile = fs::canonicalize(dir.path()).unwrap();
        let f = dir.path().join("a.txt");
        fs::write(&f, b"aaa").unwrap();
        let file = deletable_path(&f.to_string_lossy(), &profile, 0).unwrap();
        assert!(fs::rename(&f, dir.path().join("b.txt")).is_err());
        file.delete().unwrap();
        assert!(!f.exists());
        assert!(!dir.path().join("b.txt").exists());
    }

    /// `std::fs::remove_file` deletes a read-only file; the handle-based
    /// deletion that replaced it keeps doing so.
    #[test]
    fn a_read_only_file_is_still_deleted_permanently() {
        let dir = TempDir::new().unwrap();
        let profile = fs::canonicalize(dir.path()).unwrap();
        let f = dir.path().join("a.txt");
        fs::write(&f, b"aaa").unwrap();
        let mut permissions = fs::metadata(&f).unwrap().permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&f, permissions).unwrap();
        deletable_path(&f.to_string_lossy(), &profile, 0)
            .unwrap()
            .delete()
            .unwrap();
        assert!(!f.exists());
    }

    #[test]
    fn only_an_empty_real_directory_below_the_profile_is_removed() {
        let base = TempDir::new().unwrap();
        let profile_dir = base.path().join("profile");
        let outside = base.path().join("outside");
        fs::create_dir_all(profile_dir.join("empty")).unwrap();
        fs::create_dir_all(profile_dir.join("full")).unwrap();
        fs::write(profile_dir.join(r"full\keep.txt"), b"keep").unwrap();
        fs::create_dir_all(&outside).unwrap();
        junction(&profile_dir.join("link"), &outside);
        let profile = fs::canonicalize(&profile_dir).unwrap();

        assert!(remove_empty_directory(&profile_dir.join("full"), &profile).is_err());
        assert!(profile_dir.join(r"full\keep.txt").exists());
        assert!(remove_empty_directory(&profile_dir.join("link"), &profile).is_err());
        assert!(
            profile_dir.join("link").exists(),
            "the junction itself stays"
        );
        assert!(outside.exists());
        assert!(remove_empty_directory(&profile_dir, &profile).is_err());
        assert!(remove_empty_directory(&outside, &profile).is_err());
        assert!(outside.exists());
        remove_empty_directory(&profile_dir.join("empty"), &profile).unwrap();
        assert!(!profile_dir.join("empty").exists());
    }

    /// `Trash` mode through `remove_like_the_shell`, with every call's paths.
    fn trash_recorded(rule: &Rule, profile: &Path) -> (CleanReport, Vec<Vec<PathBuf>>) {
        let lookup = lookup_for(profile);
        let calls = std::cell::RefCell::new(Vec::<Vec<PathBuf>>::new());
        let trash = |paths: &[PathBuf]| {
            calls.borrow_mut().push(paths.to_vec());
            remove_like_the_shell(paths)
        };
        let report = clean_rule_with_trash(
            rule,
            CleanMode::Trash,
            &lookup,
            &forbidden_recycle_query,
            &forbidden_recycle_empty,
            &trash,
            &mut |_, _| {},
        )
        .unwrap();
        (report, calls.into_inner())
    }

    /// Each call's paths relative to `%TEMP%`, folded, as sets.
    fn handed_below(temp: &Path, calls: &[Vec<PathBuf>]) -> Vec<HashSet<String>> {
        let canon = fs::canonicalize(temp).unwrap();
        calls
            .iter()
            .map(|call| {
                call.iter()
                    .map(|p| folded(p.strip_prefix(&canon).unwrap()))
                    .collect()
            })
            .collect()
    }

    fn set(names: &[&str]) -> HashSet<String> {
        names.iter().map(|name| name.to_string()).collect()
    }

    fn write_below(root: &Path, files: &[(&str, &str)]) {
        for (rel, body) in files {
            let path = root.join(rel);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, body).unwrap();
        }
    }

    /// The item: a folder whose every file the run approved goes to the bin
    /// as one, the folders inside it with it. A folder holding anything else —
    /// an excluded file, an empty folder, a junction — goes file by file and
    /// stays, as the sweep would have left it; a whole folder below it still
    /// goes whole.
    #[test]
    fn a_folder_of_approved_files_goes_whole_and_anything_else_keeps_it_file_by_file() {
        let dir = TempDir::new().unwrap();
        let temp = dir.path().join(r"AppData\Local\Temp");
        let elsewhere = dir.path().join("Elsewhere");
        write_below(
            &temp,
            &[
                ("a.txt", "a"),
                (r"whole\b.txt", "bb"),
                (r"whole\inner\deeper\c.txt", "ccc"),
                (r"excluded\d.txt", "dddd"),
                (r"excluded\e.keep", "kept"),
                (r"empty_inside\f.txt", "f"),
                (r"linked\g.txt", "g"),
                (r"mixed\whole_below\h.txt", "h"),
                (r"mixed\i.keep", "kept"),
            ],
        );
        fs::create_dir_all(temp.join(r"empty_inside\nothing")).unwrap();
        write_below(&elsewhere, &[("precious.txt", "precious")]);
        junction(&temp.join(r"linked\link"), &elsewhere);
        let rule = Rule {
            exclude: vec![r"%TEMP%\**\*.keep".into()],
            ..temp_rule(Risk::Medium)
        };

        let (report, calls) = trash_recorded(&rule, dir.path());

        assert_eq!(
            handed_below(&temp, &calls),
            vec![
                set(&["mixed/whole_below", "whole"]),
                set(&[
                    "a.txt",
                    "empty_inside/f.txt",
                    "excluded/d.txt",
                    "linked/g.txt"
                ]),
            ],
            "the whole folders in one call, then the other files"
        );
        assert_eq!(report.deleted, 7, "every file counts, in a folder or not");
        assert_eq!(report.recycled_bytes, 13);
        assert!(report.skipped.is_empty(), "{:?}", report.skipped);
        assert!(!temp.join("whole").exists());
        assert!(!temp.join(r"mixed\whole_below").exists());
        assert!(temp.join(r"mixed\i.keep").exists());
        assert!(temp.join(r"excluded\e.keep").exists());
        assert!(temp.join(r"empty_inside\nothing").is_dir());
        assert!(fs::symlink_metadata(temp.join(r"linked\link")).is_ok());
        assert_eq!(
            fs::read(elsewhere.join("precious.txt")).unwrap(),
            b"precious"
        );
    }

    /// The age guard holds for a whole folder as for the sweep: the folder
    /// and every folder in it untouched for the rule's age, every file in it
    /// old enough. Otherwise its old files go one by one and the rest stays.
    #[test]
    fn under_an_age_gated_rule_only_an_old_folder_of_old_files_goes_whole() {
        let dir = TempDir::new().unwrap();
        let temp = dir.path().join(r"AppData\Local\Temp");
        write_below(
            &temp,
            &[
                (r"old\f.txt", "f"),
                (r"old\inner\g.txt", "g"),
                (r"fresh\h.txt", "h"),
                (r"recent_inside\i.txt", "i"),
                (r"recent_inside\new.txt", "new"),
            ],
        );
        for file in [
            r"old\f.txt",
            r"old\inner\g.txt",
            r"fresh\h.txt",
            r"recent_inside\i.txt",
        ] {
            age_two_days(&temp.join(file));
        }
        for folder in [r"old\inner", "old", "recent_inside"] {
            age_two_days(&temp.join(folder));
        }
        let mut rule = temp_rule(Risk::Medium);
        rule.min_age_hours = 24;

        let (report, calls) = trash_recorded(&rule, dir.path());

        assert_eq!(
            handed_below(&temp, &calls),
            vec![set(&["old"]), set(&["fresh/h.txt", "recent_inside/i.txt"])]
        );
        assert_eq!(report.deleted, 4);
        assert!(!temp.join("old").exists());
        assert!(temp.join("fresh").is_dir(), "touched within the rule's age");
        assert_eq!(
            fs::read(temp.join(r"recent_inside\new.txt")).unwrap(),
            b"new"
        );
    }

    /// Runs `check` on the plan of `rule` over the profile at `profile_dir`.
    fn with_plan(profile_dir: &Path, rule: &Rule, check: impl FnOnce(&TrashPlan, &Path)) {
        let lookup = lookup_for(profile_dir);
        let profile = fs::canonicalize(profile_dir).unwrap();
        let scan = scan_rule_with_api(rule, &lookup, &forbidden_recycle_query).unwrap();
        let patterns = crate::rules::resolved_paths_with(rule, &lookup).unwrap();
        let excludes = crate::rules::resolved_excludes_with(rule, &lookup).unwrap();
        let roots = sweep_roots(&patterns, &Cancellation::default());
        let include = build_set(&patterns).unwrap();
        let exclude = build_set(&excludes).unwrap();
        let plan = TrashPlan::new(
            &scan.paths,
            &roots,
            &include,
            &exclude,
            None,
            rule.min_age_hours,
        );
        check(&plan, &profile);
    }

    fn the_only_whole_folder(plan: &TrashPlan) -> WholeFolder {
        let mut folders: Vec<WholeFolder> = plan
            .items(&Cancellation::default())
            .into_iter()
            .filter_map(|item| match item {
                TrashItem::Folder(folder) => Some(folder),
                TrashItem::File(_) => None,
            })
            .collect();
        assert_eq!(folders.len(), 1);
        folders.pop().unwrap()
    }

    /// The plan read `sub` whole; by the time its batch is flushed it is a
    /// junction to elsewhere. Its second check, under the pins, refuses it and
    /// gives its files back — which the file-by-file guard then refuses too.
    /// The shell never sees it.
    #[test]
    fn a_whole_folder_swapped_for_a_junction_before_its_flush_is_refused() {
        for target_inside_profile in [false, true] {
            let base = TempDir::new().unwrap();
            let profile_dir = base.path().join("profile");
            let temp = profile_dir.join(r"AppData\Local\Temp");
            let victim_dir = temp.join("sub");
            let target = if target_inside_profile {
                profile_dir.join("precious")
            } else {
                base.path().join("outside")
            };
            write_below(&victim_dir, &[("b.txt", "old junk"), ("c.txt", "old junk")]);
            write_below(&target, &[("b.txt", "precious"), ("c.txt", "precious")]);

            with_plan(&profile_dir, &temp_rule(Risk::Medium), |plan, profile| {
                let folder = the_only_whole_folder(plan);
                assert_eq!(folder.files.len(), 2);

                fs::rename(&victim_dir, profile_dir.join("retained")).unwrap();
                junction(&victim_dir, &target);

                let handed = std::cell::RefCell::new(Vec::<PathBuf>::new());
                let trash = |paths: &[PathBuf]| {
                    handed.borrow_mut().extend(paths.iter().cloned());
                    remove_like_the_shell(paths)
                };
                let mut report = CleanReport::default();
                let back = send_folders_to_trash(
                    vec![folder],
                    plan,
                    &trash,
                    &mut report,
                    &mut Vec::new(),
                    profile,
                    &Cancellation::default(),
                );

                assert!(handed.borrow().is_empty(), "{:?}", handed.borrow());
                assert_eq!(report.deleted, 0);
                assert_eq!(back.len(), 2, "its files go back to the queue");
                for index in back {
                    let refused = deletable_path(&plan.paths[index], profile, 0).unwrap_err();
                    assert!(
                        refused.contains("reparse") || refused.contains("outside the user profile"),
                        "{refused}"
                    );
                }
            });
            assert_eq!(fs::read(target.join("b.txt")).unwrap(), b"precious");
            assert_eq!(fs::read(target.join("c.txt")).unwrap(), b"precious");
        }
    }

    /// A file that appears in a whole folder after the plan read it is no file
    /// this run approved: the folder stays where it is, and what was planned
    /// goes one by one.
    #[test]
    fn a_file_added_to_a_whole_folder_before_its_flush_keeps_it_in_place() {
        let dir = TempDir::new().unwrap();
        let sub = dir.path().join(r"AppData\Local\Temp\sub");
        write_below(&sub, &[("b.txt", "old junk"), ("c.txt", "old junk")]);

        with_plan(dir.path(), &temp_rule(Risk::Medium), |plan, profile| {
            let folder = the_only_whole_folder(plan);
            fs::write(sub.join("new.txt"), b"just written").unwrap();

            let mut report = CleanReport::default();
            let back = send_folders_to_trash(
                vec![folder],
                plan,
                &|paths: &[PathBuf]| panic!("the shell was handed {paths:?}"),
                &mut report,
                &mut Vec::new(),
                profile,
                &Cancellation::default(),
            );

            assert_eq!(back.len(), 2);
            assert_eq!(report.deleted, 0);
        });
        assert_eq!(fs::read(sub.join("new.txt")).unwrap(), b"just written");
    }

    /// A failed call leaves each folder either moved — one rename — and
    /// credited with its files, or in place, its files then going one by one.
    #[test]
    fn a_failed_folder_batch_credits_what_moved_and_sends_the_rest_file_by_file() {
        let dir = TempDir::new().unwrap();
        let temp = dir.path().join(r"AppData\Local\Temp");
        write_below(
            &temp,
            &[
                (r"one\a.txt", "a"),
                (r"one\b.txt", "b"),
                (r"two\c.txt", "c"),
            ],
        );
        let lookup = lookup_for(dir.path());
        let calls = std::cell::RefCell::new(Vec::<Vec<PathBuf>>::new());
        let trash = |paths: &[PathBuf]| {
            calls.borrow_mut().push(paths.to_vec());
            if paths.len() > 1 {
                // The shell moved the first folder, then gave up on the batch.
                fs::remove_dir_all(&paths[0]).unwrap();
                return Err("the operation could not be completed".to_string());
            }
            remove_like_the_shell(paths)
        };

        let report = clean_rule_with_trash(
            &temp_rule(Risk::Medium),
            CleanMode::Trash,
            &lookup,
            &forbidden_recycle_query,
            &forbidden_recycle_empty,
            &trash,
            &mut |_, _| {},
        )
        .unwrap();

        assert_eq!(
            handed_below(&temp, &calls.borrow()),
            vec![set(&["one", "two"]), set(&["two/c.txt"])]
        );
        assert_eq!(report.deleted, 3);
        assert!(report.skipped.is_empty(), "{:?}", report.skipped);
        assert!(!temp.join("one").exists());
        assert!(!temp.join("two").exists(), "emptied, then swept");
    }

    /// While the shell has a whole folder, every folder above it is held: the
    /// folder it names cannot be moved elsewhere under the same path.
    #[test]
    fn the_folders_above_a_whole_folder_cannot_be_swapped_while_the_shell_has_it() {
        let dir = TempDir::new().unwrap();
        let temp = dir.path().join(r"AppData\Local\Temp");
        write_below(&temp, &[(r"sub\b.txt", "b")]);
        let lookup = lookup_for(dir.path());
        let trash = |paths: &[PathBuf]| {
            assert!(
                fs::rename(&temp, temp.with_file_name("Elsewhere")).is_err(),
                "an ancestor of the folder was renamed while the shell had it"
            );
            remove_like_the_shell(paths)
        };

        let report = clean_rule_with_trash(
            &temp_rule(Risk::Medium),
            CleanMode::Trash,
            &lookup,
            &forbidden_recycle_query,
            &forbidden_recycle_empty,
            &trash,
            &mut |_, _| {},
        )
        .unwrap();

        assert_eq!(report.deleted, 1);
        assert!(!temp.join("sub").exists());
        fs::rename(&temp, temp.with_file_name("Elsewhere"))
            .expect("the folders are released once the batch is over");
    }

    /// Folders are batched until they hold `TRASH_BATCH` files, so a big one
    /// is its own call, and the progress still moves that often.
    #[test]
    fn folders_are_batched_by_the_files_they_hold() {
        let dir = TempDir::new().unwrap();
        let temp = dir.path().join(r"AppData\Local\Temp");
        fs::create_dir_all(temp.join("big")).unwrap();
        for n in 0..TRASH_BATCH {
            fs::write(temp.join("big").join(format!("f{n:05}.txt")), b"junk").unwrap();
        }
        write_below(&temp, &[(r"small\a.txt", "a"), (r"tiny\b.txt", "b")]);
        let lookup = lookup_for(dir.path());
        let calls = std::cell::RefCell::new(Vec::<Vec<PathBuf>>::new());
        let trash = |paths: &[PathBuf]| {
            calls.borrow_mut().push(paths.to_vec());
            remove_like_the_shell(paths)
        };
        let mut ticks = Vec::<(u64, u64)>::new();

        let report = clean_rule_with_trash(
            &temp_rule(Risk::Medium),
            CleanMode::Trash,
            &lookup,
            &forbidden_recycle_query,
            &forbidden_recycle_empty,
            &trash,
            &mut |d, b| ticks.push((d, b)),
        )
        .unwrap();

        assert_eq!(
            handed_below(&temp, &calls.borrow()),
            vec![set(&["big"]), set(&["small", "tiny"])]
        );
        assert_eq!(report.deleted, TRASH_BATCH as u64 + 2);
        assert_eq!(
            ticks,
            vec![
                (TRASH_BATCH as u64, TRASH_BATCH as u64 * 4),
                (TRASH_BATCH as u64 + 2, TRASH_BATCH as u64 * 4 + 2),
            ]
        );
    }

    /// `Permanent` mode stays one deletion per file — and therefore one
    /// tick per file, which is what the harness uses to reach inside the loop.
    #[test]
    fn permanent_mode_ticks_once_per_file_and_trash_mode_once_per_batch() {
        let dir = TempDir::new().unwrap();
        temp_files(dir.path(), TRASH_BATCH + 1);
        let lookup = lookup_for(dir.path());
        let mut ticks = Vec::<(u64, u64)>::new();
        clean_rule_with_api(
            &temp_rule(Risk::Low),
            CleanMode::Permanent,
            &lookup,
            &forbidden_recycle_query,
            &forbidden_recycle_empty,
            &mut |d, b| ticks.push((d, b)),
        )
        .unwrap();
        assert_eq!(ticks.len(), TRASH_BATCH + 1);
        assert_eq!(
            *ticks.last().unwrap(),
            ((TRASH_BATCH + 1) as u64, (TRASH_BATCH + 1) as u64 * 4)
        );

        let dir = TempDir::new().unwrap();
        temp_files(dir.path(), TRASH_BATCH + 1);
        let lookup = lookup_for(dir.path());
        let trash = |paths: &[PathBuf]| {
            paths
                .iter()
                .try_for_each(|p| fs::remove_file(p).map_err(|e| e.to_string()))
        };
        let mut ticks = Vec::<(u64, u64)>::new();
        clean_rule_with_trash(
            &temp_rule(Risk::Medium),
            CleanMode::Trash,
            &lookup,
            &forbidden_recycle_query,
            &forbidden_recycle_empty,
            &trash,
            &mut |d, b| ticks.push((d, b)),
        )
        .unwrap();
        assert_eq!(
            ticks,
            vec![
                (TRASH_BATCH as u64, TRASH_BATCH as u64 * 4),
                ((TRASH_BATCH + 1) as u64, (TRASH_BATCH + 1) as u64 * 4),
            ]
        );
    }

    #[test]
    fn a_locked_file_ends_up_in_skipped() {
        let dir = fake_profile();
        let lookup = lookup_for(dir.path());
        let temp = dir.path().join("AppData").join("Local").join("Temp");
        let locked = temp.join("a.txt");
        // Opened for writing with sharing denied: Windows returns
        // ERROR_SHARING_VIOLATION to any delete attempt.
        let _handle = {
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                OpenOptions::new()
                    .write(true)
                    .share_mode(0)
                    .open(&locked)
                    .unwrap()
            }
            #[cfg(not(windows))]
            {
                OpenOptions::new().write(true).open(&locked).unwrap()
            }
        };

        let rule = temp_rule(Risk::Low);
        let report = clean_rule_with_api(
            &rule,
            CleanMode::Permanent,
            &lookup,
            &forbidden_recycle_query,
            &forbidden_recycle_empty,
            &mut |_, _| {},
        )
        .unwrap();

        assert_eq!(report.deleted, 1);
        assert_eq!(report.freed_bytes, 5);
        assert_eq!(report.skipped.len(), 1);
        assert!(report.skipped[0].path.ends_with("a.txt"));
        assert!(!report.skipped[0].reason.is_empty());
        assert!(locked.exists());
    }

    #[test]
    fn cleaning_removes_the_emptied_directories_but_not_the_root() {
        // Without this pass, %TEMP% keeps tens of thousands of empty
        // directories: every scan has to walk them again to find nothing, and
        // the user sees a folder that still looks full.
        let dir = fake_profile();
        let lookup = lookup_for(dir.path());
        let temp = dir.path().join("AppData").join("Local").join("Temp");
        fs::create_dir_all(temp.join(r"keep\deep")).unwrap();
        fs::write(temp.join(r"keep\c.keep"), b"c").unwrap();
        fs::write(temp.join(r"keep\deep\d.txt"), b"d").unwrap();
        fs::create_dir_all(temp.join(r"nested\a\b")).unwrap();
        fs::write(temp.join(r"nested\a\b\e.txt"), b"e").unwrap();

        let rule = Rule {
            exclude: vec![r"%TEMP%\**\*.keep".into()],
            ..temp_rule(Risk::Low)
        };
        clean_rule_with_api(
            &rule,
            CleanMode::Permanent,
            &lookup,
            &forbidden_recycle_query,
            &forbidden_recycle_empty,
            &mut |_, _| {},
        )
        .unwrap();

        assert!(temp.exists(), "the rule root is never removed");
        assert!(!temp.join("sub").exists(), "sub, emptied, must disappear");
        assert!(
            !temp.join(r"keep\deep").exists(),
            "deep, emptied, must disappear"
        );
        assert!(
            temp.join("keep").exists(),
            "keep still holds c.keep: remove_dir must fail and be ignored"
        );
        assert!(
            !temp.join("nested").exists(),
            "deepest first: b, then a, then nested, each emptied in turn"
        );
    }

    /// The sweep tried every empty folder the include globs matched: a folder
    /// an application had just created in `%TEMP%` and was about to fill, and
    /// an empty folder the user had excluded (`keep\**` matches what is in
    /// `keep`, not `keep`), went with the ones the run emptied.
    #[test]
    fn an_empty_folder_this_run_did_not_empty_survives() {
        let dir = fake_profile();
        let lookup = lookup_for(dir.path());
        let temp = dir.path().join(r"AppData\Local\Temp");
        let fresh = temp.join("{3F2504E0-4F89-11D3-9A0C-0305E82C3301}");
        fs::create_dir(&fresh).unwrap();
        fs::create_dir_all(temp.join(r"keep\inner")).unwrap();

        let rule = Rule {
            exclude: vec![r"%TEMP%\keep\**".into()],
            ..temp_rule(Risk::Low)
        };
        let report = clean_rule_with_api(
            &rule,
            CleanMode::Permanent,
            &lookup,
            &forbidden_recycle_query,
            &forbidden_recycle_empty,
            &mut |_, _| {},
        )
        .unwrap();

        assert_eq!(report.deleted, 2);
        assert!(!temp.join("sub").exists(), "sub, emptied, must disappear");
        assert!(
            fresh.exists(),
            "an empty folder the run did not empty stays"
        );
        assert!(
            temp.join(r"keep\inner").exists(),
            "an excluded folder stays"
        );
    }

    /// The exclusion set is tested against a candidate folder itself, not only
    /// against what it holds: `dir\**` keeps `dir`. Driven directly, since a
    /// file under an excluded folder is never deleted to make it a candidate.
    #[test]
    fn a_folder_exclusion_keeps_the_folder_itself() {
        let dir = TempDir::new().unwrap();
        let temp = dir.path().join(r"AppData\Local\Temp");
        fs::create_dir_all(temp.join("cache")).unwrap();
        let profile = fs::canonicalize(dir.path()).unwrap();
        let lookup = lookup_for(dir.path());
        let rule = Rule {
            exclude: vec![r"%TEMP%\cache\**".into()],
            ..temp_rule(Risk::Low)
        };
        let patterns = crate::rules::resolved_paths_with(&rule, &lookup).unwrap();
        let excludes = crate::rules::resolved_excludes_with(&rule, &lookup).unwrap();
        let gone = temp.join(r"cache\a.txt").to_string_lossy().to_string();

        remove_emptied_directories(
            &[gone],
            &sweep_roots(&patterns, &Cancellation::default()),
            &patterns,
            &excludes,
            &profile,
            None,
            &Cancellation::default(),
        )
        .unwrap();

        assert!(temp.join("cache").exists());
    }

    /// A folder behind a junction, or the junction itself, is never removed:
    /// `remove_dir` on a junction erases the link, and below it the folder
    /// is someone else's. The scan does not enter a reparse point, so no
    /// deleted file lies there; the sweep is driven directly to prove the
    /// guard holds on its own.
    #[test]
    fn the_sweep_never_removes_a_junction_or_a_folder_behind_one() {
        let dir = TempDir::new().unwrap();
        let temp = dir.path().join(r"AppData\Local\Temp");
        let elsewhere = dir.path().join("Elsewhere");
        fs::create_dir_all(&temp).unwrap();
        fs::create_dir_all(elsewhere.join("empty")).unwrap();
        junction(&temp.join("link"), &elsewhere);
        let profile = fs::canonicalize(dir.path()).unwrap();
        let lookup = lookup_for(dir.path());
        let rule = temp_rule(Risk::Low);
        let patterns = crate::rules::resolved_paths_with(&rule, &lookup).unwrap();
        let gone = temp.join(r"link\empty\a.txt").to_string_lossy().to_string();

        remove_emptied_directories(
            &[gone],
            &sweep_roots(&patterns, &Cancellation::default()),
            &patterns,
            &[],
            &profile,
            None,
            &Cancellation::default(),
        )
        .unwrap();

        assert!(
            elsewhere.join("empty").exists(),
            "the target's folder stays"
        );
        assert!(
            fs::symlink_metadata(temp.join("link")).is_ok(),
            "the junction stays"
        );
    }

    /// Sets a file's or a folder's modification time two days back.
    /// `FILE_FLAG_BACKUP_SEMANTICS` is what opens a directory, and
    /// `FILE_WRITE_ATTRIBUTES` all `set_modified` needs.
    fn age_two_days(path: &Path) {
        use std::os::windows::fs::OpenOptionsExt;
        let old = std::time::SystemTime::now() - std::time::Duration::from_secs(48 * 3600);
        fs::OpenOptions::new()
            .access_mode(0x100)
            .custom_flags(0x0200_0000)
            .open(path)
            .unwrap()
            .set_modified(old)
            .unwrap();
    }

    /// Deleting a file restamps its folder, so the age guard reads each
    /// folder's time from before the run deleted anything. A folder nothing
    /// had touched for the rule's age goes once the run empties it, nested
    /// ones included; a folder touched recently stays even though its old
    /// file went. Read after the deletions, the guard kept both.
    #[test]
    fn an_age_gated_rule_removes_an_old_folder_it_emptied_and_keeps_a_fresh_one() {
        let dir = TempDir::new().unwrap();
        let temp = dir.path().join(r"AppData\Local\Temp");
        fs::create_dir_all(temp.join(r"old\inner")).unwrap();
        fs::create_dir_all(temp.join("fresh")).unwrap();
        let in_old = temp.join(r"old\inner\f.txt");
        let in_fresh = temp.join(r"fresh\f.txt");
        fs::write(&in_old, b"junk").unwrap();
        fs::write(&in_fresh, b"junk").unwrap();
        age_two_days(&in_old);
        age_two_days(&in_fresh);
        age_two_days(&temp.join(r"old\inner"));
        age_two_days(&temp.join("old"));
        let lookup = lookup_for(dir.path());
        let mut rule = temp_rule(Risk::Low);
        rule.min_age_hours = 24;

        let report = clean_rule_with_api(
            &rule,
            CleanMode::Permanent,
            &lookup,
            &forbidden_recycle_query,
            &forbidden_recycle_empty,
            &mut |_, _| {},
        )
        .unwrap();

        assert_eq!(report.deleted, 2);
        assert!(!in_old.exists() && !in_fresh.exists());
        assert!(
            !temp.join("old").exists(),
            "old, untouched for two days, must go with inner once emptied"
        );
        assert!(
            temp.join("fresh").exists(),
            "fresh was touched within the rule's age: it stays"
        );
    }

    #[test]
    fn cleaning_keeps_an_excluded_file_after_a_case_only_rename() {
        let dir = fake_profile();
        let lookup = lookup_for(dir.path());
        let temp = dir.path().join("AppData").join("Local").join("Temp");
        let kept = temp.join("keep.txt");
        fs::write(&kept, b"keep").unwrap();
        let renamed = temp.join("KEEP.TXT");
        fs::rename(&kept, &renamed).unwrap();

        let rule = Rule {
            exclude: vec![r"%TEMP%\**\Keep.txt".into()],
            ..temp_rule(Risk::Low)
        };
        let report = clean_rule_with_api(
            &rule,
            CleanMode::Permanent,
            &lookup,
            &forbidden_recycle_query,
            &forbidden_recycle_empty,
            &mut |_, _| {},
        )
        .unwrap();

        assert_eq!(report.deleted, 2);
        assert!(
            renamed.exists(),
            "the renamed exclusion must remain protected"
        );
        assert_eq!(fs::read(&renamed).unwrap(), b"keep");
    }

    /// The empty-directory sweep has exactly the scope of the rule: without
    /// the `include.is_match` guard it would erase directories the rule was
    /// never allowed to touch.
    #[test]
    fn an_empty_directory_outside_the_rule_patterns_survives() {
        let dir = fake_profile();
        let lookup = lookup_for(dir.path());
        let temp = dir.path().join("AppData").join("Local").join("Temp");
        // Empty, under the walked root, but does not match `*.txt`.
        fs::create_dir_all(temp.join("stranger")).unwrap();

        let rule = Rule {
            paths: vec![r"%TEMP%\**\*.txt".into()],
            ..temp_rule(Risk::Low)
        };
        let report = clean_rule_with_api(
            &rule,
            CleanMode::Permanent,
            &lookup,
            &forbidden_recycle_query,
            &forbidden_recycle_empty,
            &mut |_, _| {},
        )
        .unwrap();

        assert_eq!(report.deleted, 2);
        assert!(
            temp.join("stranger").exists(),
            "an empty directory outside the rule patterns must not be removed"
        );
        assert!(
            temp.join("sub").exists(),
            "neither must sub: emptied by the rule, but outside its patterns"
        );
    }

    #[test]
    fn cleaning_an_empty_directory_does_nothing() {
        let dir = TempDir::new().unwrap();
        let lookup = lookup_for(dir.path());
        let rule = temp_rule(Risk::Low);
        let report = clean_rule_with_api(
            &rule,
            CleanMode::Permanent,
            &lookup,
            &forbidden_recycle_query,
            &forbidden_recycle_empty,
            &mut |_, _| {},
        )
        .unwrap();
        assert_eq!(report.deleted, 0);
        assert_eq!(report.freed_bytes, 0);
        assert!(report.skipped.is_empty());
    }

    #[test]
    fn merge_adds_two_reports_together() {
        let mut a = CleanReport {
            freed_bytes: 10,
            recycled_bytes: 0,
            cancelled: false,
            deleted: 2,
            skipped: vec![SkippedItem::new("x", "y")],
        };
        a.merge(CleanReport {
            freed_bytes: 5,
            recycled_bytes: 0,
            cancelled: false,
            deleted: 1,
            skipped: vec![SkippedItem::new("z", "w")],
        });
        assert_eq!(a.freed_bytes, 15);
        assert_eq!(a.deleted, 3);
        assert_eq!(a.skipped.len(), 2);
    }

    /// The two messages the maintainer actually saw on their own machine,
    /// plus the rest of the class. The point of the codes is that the window
    /// can say "File in use or locked" instead of quoting either of these.
    #[test]
    fn the_raw_failure_messages_map_to_stable_codes() {
        assert_eq!(
            skip_code(
                r#"Error during a `trash` operation: Unknown { description: "Some operations were aborted" }"#
            ),
            SKIP_IN_USE
        );
        // trash 5.4.0 per-item failures: the `Display` of `Os { .. }` as
        // `describe_item_failure` (lower-case HRESULT) or
        // `From<windows::core::Error>` (upper-case, from `windows-result`)
        // build it.
        assert_eq!(
            skip_code(
                r#"Error during a `trash` operation: Os { code: -2144927705, description: "windows error: C:\\Users\\t\\x.log: the source is in use by another process (0x80270027)" }"#
            ),
            SKIP_IN_USE
        );
        assert_eq!(
            skip_code(
                r#"Error during a `trash` operation: Os { code: -2144927711, description: "windows error: C:\\Users\\t\\x.log: access denied to the source (0x80270021) (and 2 more item(s))" }"#
            ),
            SKIP_ACCESS_DENIED
        );
        assert_eq!(
            skip_code(
                r#"Error during a `trash` operation: Os { code: -2144927681, description: "windows error: C:\\Users\\t\\x.log: the item is read-only (0x8027003f)" }"#
            ),
            SKIP_ACCESS_DENIED
        );
        assert_eq!(
            skip_code(
                r#"Error during a `trash` operation: Os { code: -2144927709, description: "windows error: C:\\Users\\t\\x.log: the source does not exist or is unavailable (0x80270023)" }"#
            ),
            SKIP_NOT_FOUND
        );
        assert_eq!(
            skip_code(
                r#"Error during a `trash` operation: Os { code: -2147024864, description: "windows error: C:\\Users\\t\\x.log: Le processus ne peut pas accéder au fichier. (0x80070020)" }"#
            ),
            SKIP_IN_USE,
            "a Win32 error wrapped as an HRESULT maps by its low word, whatever the language"
        );
        assert_eq!(
            skip_code(
                r#"Error during a `trash` operation: Os { code: -2147024891, description: "windows error: Accès refusé. (0x80070005)" }"#
            ),
            SKIP_ACCESS_DENIED
        );
        assert_eq!(
            skip_code(
                r#"Error during a `trash` operation: Os { code: -2144927730, description: "windows error: C:\\Users\\t\\(0x80270027)\\x.log: the Recycle Bin is not available on this drive (0x8027000e)" }"#
            ),
            SKIP_OTHER,
            "the code is the last `(0x…)`, not one inside the path"
        );
        assert_eq!(
            skip_code("The file cannot be accessed by the system. (os error 1920)"),
            SKIP_ACCESS_DENIED
        );
        assert_eq!(
            skip_code(
                "The process cannot access the file because it is being used by another process. (os error 32)"
            ),
            SKIP_IN_USE
        );
        assert_eq!(skip_code("locked (os error 33)"), SKIP_IN_USE);
        assert_eq!(
            skip_code("Access is denied. (os error 5)"),
            SKIP_ACCESS_DENIED
        );
        assert_eq!(skip_code("not found (os error 2)"), SKIP_NOT_FOUND);
        assert_eq!(
            skip_code("not a regular file"),
            SKIP_OTHER,
            "our own guard refusals have no os error and no shell wording"
        );
    }

    /// The code is derived, never passed in: a call site cannot set one that
    /// disagrees with the message next to it.
    #[test]
    fn a_skipped_item_carries_both_the_raw_message_and_its_code() {
        let item = SkippedItem::new(r"C:\x\y.log", "Access is denied. (os error 5)");
        assert_eq!(item.code, SKIP_ACCESS_DENIED);
        assert_eq!(item.reason, "Access is denied. (os error 5)");
    }

    #[test]
    fn the_recycle_bin_rule_calls_the_recycle_bin_api() {
        let dir = TempDir::new().unwrap();
        let lookup = lookup_for(dir.path());
        let bin = FakeBin::new((4, 4096), (0, 0));
        let report = clean_rule_with_api(
            &recycle_bin_rule(),
            CleanMode::Auto,
            &lookup,
            &|| bin.query(),
            &|| bin.empty(),
            &mut |_, _| {},
        )
        .unwrap();
        assert_eq!(report.deleted, 4);
        assert_eq!(report.freed_bytes, 4096);
        assert!(report.skipped.is_empty());
    }

    /// The report used to repeat the measure taken before emptying, even when
    /// the shell left items behind. What went is now measured.
    #[test]
    fn items_left_in_the_bin_are_not_counted_as_freed() {
        let dir = TempDir::new().unwrap();
        let lookup = lookup_for(dir.path());
        let bin = FakeBin::new((10, 1000), (3, 300));
        let report = clean_rule_with_api(
            &recycle_bin_rule(),
            CleanMode::Auto,
            &lookup,
            &|| bin.query(),
            &|| bin.empty(),
            &mut |_, _| {},
        )
        .unwrap();
        assert_eq!(report.deleted, 7);
        assert_eq!(report.freed_bytes, 700);
        assert_eq!(report.recycled_bytes, 0);
        assert_eq!(report.skipped.len(), 1, "{:?}", report.skipped);
        assert_eq!(report.skipped[0].path, "Recycle Bin");
        assert!(
            report.skipped[0].reason.contains("3 item(s)"),
            "{:?}",
            report.skipped
        );
    }

    #[test]
    fn a_bin_that_cannot_be_measured_again_reports_what_it_emptied() {
        let dir = TempDir::new().unwrap();
        let lookup = lookup_for(dir.path());
        let emptied = std::cell::Cell::new(false);
        let report = clean_rule_with_api(
            &recycle_bin_rule(),
            CleanMode::Auto,
            &lookup,
            &|| {
                if emptied.get() {
                    Err("SHQueryRecycleBinW failed".to_string())
                } else {
                    Ok((5, 500))
                }
            },
            &|| {
                emptied.set(true);
                Ok(())
            },
            &mut |_, _| {},
        )
        .unwrap();
        assert_eq!(report.deleted, 5);
        assert_eq!(report.freed_bytes, 500);
        assert!(report.skipped.is_empty());
    }

    #[test]
    fn a_failed_recycle_bin_api_call_ends_up_in_skipped() {
        let dir = TempDir::new().unwrap();
        let lookup = lookup_for(dir.path());
        let query = || Ok((4u64, 4096u64));
        let empty = || Err("access denied".to_string());
        let report = clean_rule_with_api(
            &recycle_bin_rule(),
            CleanMode::Auto,
            &lookup,
            &query,
            &empty,
            &mut |_, _| {},
        )
        .unwrap();
        assert_eq!(report.deleted, 0);
        assert_eq!(report.freed_bytes, 0);
        assert_eq!(report.skipped.len(), 1);
        assert_eq!(report.skipped[0].reason, "access denied");
    }
}
