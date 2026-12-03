//! The Space screen: where the profile's own data sits, and nothing else.
//!
//! Read-only by construction. Nothing in this module deletes, moves or writes:
//! it walks the user's known folders, ranks what it finds, and hands Explorer a
//! path to show. The gesture that removes a file stays with the user, in
//! Explorer — this is user data, not junk a rule vouched for.
//!
//! The walk has its own reparse rule, narrower than the deletion guards of
//! `scan.rs`: it reads each reparse tag and refuses only the ones that name
//! another place (`footprint`) — a junction, a symbolic link, a mount point.
//! A OneDrive Files On-Demand folder carries `FILE_ATTRIBUTE_REPARSE_POINT`
//! too, with a cloud tag that redirects nothing, and refusing it would refuse
//! Desktop, Documents and Pictures to every user of OneDrive folder backup.
//! Roots and revealed rows must still resolve under the canonical profile
//! (`space_root`): a known folder redirected outside it, or planted as a
//! junction, is refused rather than followed.

use crate::cancellation::{Cancellation, CANCELLED};
use crate::rules::{canonical_profile_with, system_env};
use crate::scan::Containment;
use serde::{Deserialize, Serialize};
use std::cmp::Reverse;
use std::collections::{BTreeMap, BinaryHeap};
use std::os::windows::fs::MetadataExt;
use std::path::Path;
use std::sync::Mutex;
use std::time::UNIX_EPOCH;
use walkdir::WalkDir;

/// Largest files handed to the front end. A hundred rows is already more than
/// anyone scrolls; the point is to show where the gigabytes are.
pub const TOP_FILES: usize = 100;
/// Largest folders handed to the front end.
pub const TOP_FOLDERS: usize = 20;
/// How far below the measured folder a directory may sit and still be ranked.
/// Exploring a discovered folder resets this depth, so deeper contents become
/// accessible without retaining an unbounded directory tree.
pub const FOLDER_DEPTH: usize = 3;

/// One measured known folder. `name` is the stable id below, not a label: the
/// front end translates it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpaceRoot {
    pub name: String,
    pub path: String,
    pub bytes: u64,
    pub files: u64,
}

/// One of the largest files. `index` is its position in this result, and the
/// handle, together with the result generation, that `space_reveal` accepts:
/// no path ever travels back from the front
/// end (`CLAUDE.md`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpaceFile {
    pub index: usize,
    pub path: String,
    pub bytes: u64,
    /// Last modification, in milliseconds since the Unix epoch, or null when
    /// the filesystem does not report one. Formatted for the locale on the
    /// front end — a date is one of the few things a dictionary cannot hold.
    pub modified: Option<u64>,
}

/// One of the largest folders, with what it holds below it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpaceFolder {
    pub index: usize,
    pub path: String,
    pub bytes: u64,
    pub files: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpaceResult {
    /// Generation assigned by LastSpace, never a caller-supplied path.
    #[serde(default)]
    pub scan_id: u64,
    /// None for the overview; otherwise the folder whose rankings are shown.
    #[serde(default)]
    pub scope: Option<SpaceRoot>,
    pub roots: Vec<SpaceRoot>,
    pub files: Vec<SpaceFile>,
    pub folders: Vec<SpaceFolder>,
    /// Entries the walk could not read or would not follow (junctions,
    /// symbolic links, mount points). Never an error: an unreadable file is not a reason to refuse the other ninety
    /// thousand.
    pub skipped_files: u64,
    /// Known folders refused because they resolve outside the profile, or are
    /// a junction or a symbolic link. Named so the user knows the total is
    /// short.
    pub skipped_roots: Vec<String>,
}

/// One step of a measurement, emitted as each root finishes. Same contract as
/// `ScanProgress`: `total_bytes` is the running total since the start, not the
/// size of the root that has just finished.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpaceProgress {
    pub done: u32,
    pub total: u32,
    pub root: String,
    pub total_bytes: u64,
}

/// What one root's walk produced, before the roots are merged and ranked.
pub struct RootScan {
    pub name: String,
    pub path: String,
    pub bytes: u64,
    pub files: u64,
    pub skipped: u64,
    /// Resolved outside the profile, or a junction or symbolic link: not
    /// walked.
    pub refused: bool,
    /// Absent from disk. Not an anomaly, and not reported: a machine with no
    /// `Music` folder simply has none.
    pub missing: bool,
    /// `(bytes, path, modified)`, largest first.
    top_files: Vec<(u64, String, Option<u64>)>,
    /// `(bytes, path, files)`, largest first.
    top_folders: Vec<(u64, String, u64)>,
}

fn modified_millis(md: &std::fs::Metadata) -> Option<u64> {
    let stamp = md.modified().ok()?;
    Some(stamp.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64)
}

const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
const FILE_ATTRIBUTE_OFFLINE: u32 = 0x0000_1000;
const FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS: u32 = 0x0040_0000;
/// Bit 29 of a reparse tag (`IsReparseTagNameSurrogate`): the reparse point
/// stands for another named entity. Set on junctions and volume mount points
/// (`IO_REPARSE_TAG_MOUNT_POINT`) and on symbolic links; clear on cloud
/// placeholders (`IO_REPARSE_TAG_CLOUD_*`), deduplicated and WOF-compressed
/// files, which are the data of the very path they sit on.
const NAME_SURROGATE: u32 = 0x2000_0000;

/// What the disk says about an entry that carries a reparse point or an
/// online-only attribute, read without following or recalling it (`on_disk`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct OnDisk {
    /// The reparse tag, or zero when the entry is not a reparse point.
    pub tag: u32,
    /// Bytes allocated on this volume: zero for a file that is online only.
    pub allocated: u64,
}

/// How the Space walk treats one entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Footprint {
    /// Walked, for a directory; counted for this many bytes, for a file.
    Local(u64),
    /// Names another place (junction, symbolic link, mount point): neither
    /// followed nor counted.
    Redirect,
    /// A reparse point whose tag cannot be read: treated like a redirect.
    Unreadable,
}

/// The reparse decision of the Space walk, apart from the disk read so it is
/// tested on its own. `probe` runs only for an entry whose `attributes` carry
/// a reparse point or an online-only flag; every other entry costs nothing
/// more than the directory listing already paid.
///
/// An online-only file (`RECALL_ON_DATA_ACCESS`, `OFFLINE`) counts for what it
/// occupies here, not for its logical size: a Documents folder kept in the
/// cloud is not where the local disk went.
pub(crate) fn footprint(
    attributes: u32,
    logical: u64,
    probe: impl FnOnce() -> Option<OnDisk>,
) -> Footprint {
    let reparse = attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0;
    let online_only =
        attributes & (FILE_ATTRIBUTE_OFFLINE | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS) != 0;
    if !reparse && !online_only {
        return Footprint::Local(logical);
    }
    let Some(disk) = probe() else {
        return Footprint::Unreadable;
    };
    if reparse && disk.tag & NAME_SURROGATE != 0 {
        return Footprint::Redirect;
    }
    Footprint::Local(if online_only { disk.allocated } else { logical })
}

/// Reads the reparse tag and the allocated size on a handle opened with
/// `FILE_FLAG_OPEN_REPARSE_POINT` and `FILE_READ_ATTRIBUTES` alone: the
/// reparse point is not followed and a cloud placeholder is not recalled.
/// `None` when the entry cannot be opened or queried.
pub(crate) fn on_disk(path: &Path) -> Option<OnDisk> {
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{
        FileAttributeTagInfo, FileStandardInfo, GetFileInformationByHandleEx,
        FILE_ATTRIBUTE_TAG_INFO, FILE_STANDARD_INFO,
    };
    const FILE_READ_ATTRIBUTES: u32 = 0x0080;
    const FILE_SHARE_ALL: u32 = 0x0007;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;

    let file = std::fs::OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_ALL)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)
        .ok()?;
    let handle = HANDLE(file.as_raw_handle());
    let mut tag = FILE_ATTRIBUTE_TAG_INFO::default();
    let mut standard = FILE_STANDARD_INFO::default();
    // SAFETY: each buffer is the structure its class names, with its own size;
    // the handle stays open for both calls because `file` outlives them.
    unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileAttributeTagInfo,
            &mut tag as *mut _ as *mut std::ffi::c_void,
            std::mem::size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32,
        )
        .ok()?;
        GetFileInformationByHandleEx(
            handle,
            FileStandardInfo,
            &mut standard as *mut _ as *mut std::ffi::c_void,
            std::mem::size_of::<FILE_STANDARD_INFO>() as u32,
        )
        .ok()?;
    }
    Some(OnDisk {
        tag: if tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            tag.ReparseTag
        } else {
            0
        },
        allocated: standard.AllocationSize.max(0) as u64,
    })
}

/// Confronts a Space root, or a row about to be revealed, with the disk:
/// `Walkable` when it exists, is not a reparse point that names another place
/// (`footprint`), and resolves under the canonical profile.
///
/// The lexical-ancestor check of `scan.rs::confined_root` is deliberately not
/// repeated: it guards deletion, and it refuses any reparse point between the
/// path and the profile, cloud folders included. Here `canonicalize` resolves
/// every junction above the path, so one that leads out of the profile is
/// still refused; one that stays inside it changes nothing for a read-only
/// measurement.
pub(crate) fn space_root(path: &str, profile_canon: &Path) -> Containment {
    let md = match std::fs::symlink_metadata(path) {
        Ok(md) => md,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Containment::Missing,
        Err(_) => return Containment::Refused,
    };
    if !matches!(
        footprint(md.file_attributes(), 0, || on_disk(Path::new(path))),
        Footprint::Local(_)
    ) {
        return Containment::Refused;
    }
    match std::fs::canonicalize(path) {
        Ok(real) if real.starts_with(profile_canon) => Containment::Walkable,
        Ok(_) => Containment::Refused,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Containment::Missing,
        Err(_) => Containment::Refused,
    }
}

/// Ranks `(bytes, path, extra)` triples: biggest first, then by path so two
/// files of the same size always come back in the same order.
fn rank<T>(mut items: Vec<(u64, String, T)>, keep: usize) -> Vec<(u64, String, T)> {
    items.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    items.truncate(keep);
    items
}

/// Walks one known folder. Never descends through a junction, a symbolic link
/// or a mount point, never leaves the profile, never fails: a root it cannot
/// walk comes back flagged, so one unreadable folder does not cost the user
/// the other five. Cloud placeholders are walked and counted (`footprint`).
pub fn walk_root(name: &str, path: &str, profile_canon: &Path) -> RootScan {
    walk_root_until(name, path, profile_canon, &Cancellation::default())
}

/// `walk_root` that stops at the next entry once `cancellation` fires. What it
/// returns then is partial, and only `scan_space_cancellable` reads it, to
/// throw it away.
fn walk_root_until(
    name: &str,
    path: &str,
    profile_canon: &Path,
    cancellation: &Cancellation,
) -> RootScan {
    let mut scan = RootScan {
        name: name.to_string(),
        path: path.to_string(),
        bytes: 0,
        files: 0,
        skipped: 0,
        refused: false,
        missing: false,
        top_files: Vec::new(),
        top_folders: Vec::new(),
    };
    match space_root(path, profile_canon) {
        Containment::Walkable => {}
        Containment::Missing => {
            scan.missing = true;
            return scan;
        }
        Containment::Refused => {
            scan.refused = true;
            return scan;
        }
    }

    // Only the largest `TOP_FILES` are ever needed: a loaded profile holds
    // hundreds of thousands of files, and keeping every path to sort at the
    // end would be tens of megabytes for a hundred rows. The heap pops the
    // *worst* candidate — `Reverse(bytes)` first, then the largest path, which
    // is the exact inverse of the final "biggest first, then path" order.
    let mut largest: BinaryHeap<(Reverse<u64>, String, Option<u64>)> = BinaryHeap::new();
    // `(bytes, files)` per directory, for the directories at most
    // `FOLDER_DEPTH` below the root.
    let mut folders: BTreeMap<String, (u64, u64)> = BTreeMap::new();

    // A directory that names another place is pruned here, before walkdir
    // can yield or enter it; one whose tag cannot be read goes with it.
    let reparse_skipped = std::cell::Cell::new(0u64);
    let walk = WalkDir::new(path)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| {
            if e.depth() == 0 {
                return true;
            }
            let Ok(md) = e.metadata() else {
                return true;
            };
            let attributes = md.file_attributes();
            if attributes & FILE_ATTRIBUTE_DIRECTORY == 0 {
                return true;
            }
            match footprint(attributes, 0, || on_disk(e.path())) {
                Footprint::Local(_) => true,
                Footprint::Redirect | Footprint::Unreadable => {
                    reparse_skipped.set(reparse_skipped.get() + 1);
                    false
                }
            }
        });

    for entry in walk {
        if cancellation.is_cancelled() {
            break;
        }
        let entry = match entry {
            Ok(e) => e,
            Err(err) => {
                if err.io_error().map(|e| e.kind()) == Some(std::io::ErrorKind::NotFound) {
                    continue;
                }
                scan.skipped += 1;
                continue;
            }
        };
        let Ok(md) = entry.metadata() else {
            scan.skipped += 1;
            continue;
        };
        // Directories were vetted by `filter_entry`. Attributes rather than
        // `file_type()`: the latter hides a file symbolic link from the count
        // of what was skipped.
        let attributes = md.file_attributes();
        if attributes & FILE_ATTRIBUTE_DIRECTORY != 0 {
            continue;
        }
        let bytes = match footprint(attributes, md.len(), || on_disk(entry.path())) {
            Footprint::Local(bytes) => bytes,
            Footprint::Redirect | Footprint::Unreadable => {
                scan.skipped += 1;
                continue;
            }
        };
        scan.bytes += bytes;
        scan.files += 1;

        largest.push((
            Reverse(bytes),
            entry.path().to_string_lossy().to_string(),
            modified_millis(&md),
        ));
        if largest.len() > TOP_FILES {
            largest.pop();
        }

        // Every ancestor directory between the root (excluded, depth 0) and
        // `FOLDER_DEPTH` carries this file's size.
        let mut depth = entry.depth().saturating_sub(1);
        let mut dir = entry.path().parent();
        while depth > 0 {
            let Some(current) = dir else { break };
            if depth <= FOLDER_DEPTH {
                let bucket = folders
                    .entry(current.to_string_lossy().to_string())
                    .or_insert((0, 0));
                bucket.0 += bytes;
                bucket.1 += 1;
            }
            depth -= 1;
            dir = current.parent();
        }
    }

    scan.skipped += reparse_skipped.get();
    scan.top_files = rank(
        largest
            .into_iter()
            .map(|(Reverse(bytes), path, modified)| (bytes, path, modified))
            .collect(),
        TOP_FILES,
    );
    scan.top_folders = rank(
        folders
            .into_iter()
            .map(|(path, (bytes, files))| (bytes, path, files))
            .collect(),
        TOP_FOLDERS,
    );
    scan
}

/// Walks every root, one thread each, and merges the rankings.
///
/// The global top N is always a subset of the union of the per-root top N, so
/// truncating inside `walk_root` costs nothing in accuracy. `progress` fires
/// once per root, as it finishes: six roots is six events, and the slowest
/// (`Documents` on a OneDrive profile) is the whole wait.
pub fn scan_space_with(
    roots: &[(String, String)],
    profile_canon: &Path,
    progress: &mut (dyn FnMut(SpaceProgress) + Send),
) -> SpaceResult {
    measure_roots(roots, profile_canon, progress, &Cancellation::default())
}

/// `scan_space_with` that the user can stop. Every walk breaks out at its next
/// entry, and the partial measurement is dropped rather than returned: a
/// cancelled request never replaces the last complete one.
pub(crate) fn scan_space_cancellable(
    roots: &[(String, String)],
    profile_canon: &Path,
    progress: &mut (dyn FnMut(SpaceProgress) + Send),
    cancellation: &Cancellation,
) -> Result<SpaceResult, String> {
    let result = measure_roots(roots, profile_canon, progress, cancellation);
    if cancellation.is_cancelled() {
        return Err(CANCELLED.to_string());
    }
    Ok(result)
}

fn measure_roots(
    roots: &[(String, String)],
    profile_canon: &Path,
    progress: &mut (dyn FnMut(SpaceProgress) + Send),
    cancellation: &Cancellation,
) -> SpaceResult {
    let total = roots.len() as u32;
    let scans: Mutex<Vec<Option<RootScan>>> = Mutex::new((0..roots.len()).map(|_| None).collect());
    // One lock around the running total, the done count and the callback: the
    // front end trusts `total_bytes` verbatim, so they must advance together.
    let progress_state = Mutex::new((0u32, 0u64, progress));

    std::thread::scope(|scope| {
        for (index, (name, path)) in roots.iter().enumerate() {
            let scans = &scans;
            let progress_state = &progress_state;
            scope.spawn(move || {
                let scan = walk_root_until(name, path, profile_canon, cancellation);
                {
                    let mut state = progress_state.lock().unwrap();
                    state.0 += 1;
                    state.1 += scan.bytes;
                    let (done, total_bytes) = (state.0, state.1);
                    (state.2)(SpaceProgress {
                        done,
                        total,
                        root: name.clone(),
                        total_bytes,
                    });
                }
                scans.lock().unwrap()[index] = Some(scan);
            });
        }
    });

    let mut result = SpaceResult {
        scan_id: 0,
        scope: None,
        roots: Vec::new(),
        files: Vec::new(),
        folders: Vec::new(),
        skipped_files: 0,
        skipped_roots: Vec::new(),
    };
    let mut files: Vec<(u64, String, Option<u64>)> = Vec::new();
    let mut folders: Vec<(u64, String, u64)> = Vec::new();
    for scan in scans.into_inner().unwrap() {
        let scan = scan.expect("every root was walked before the scope joined");
        if scan.refused {
            result.skipped_roots.push(scan.name);
            continue;
        }
        if scan.missing {
            continue;
        }
        result.skipped_files += scan.skipped;
        files.extend(scan.top_files);
        folders.extend(scan.top_folders);
        result.roots.push(SpaceRoot {
            name: scan.name,
            path: scan.path,
            bytes: scan.bytes,
            files: scan.files,
        });
    }

    result.files = rank(files, TOP_FILES)
        .into_iter()
        .enumerate()
        .map(|(index, (bytes, path, modified))| SpaceFile {
            index,
            path,
            bytes,
            modified,
        })
        .collect();
    result.folders = rank(folders, TOP_FOLDERS)
        .into_iter()
        .enumerate()
        .map(|(index, (bytes, path, files))| SpaceFolder {
            index,
            path,
            bytes,
            files,
        })
        .collect();
    result
}

/// The known folders the Space screen measures, in the order it shows them.
/// `SHGetKnownFolderPath` rather than `%USERPROFILE%\Downloads`: a folder
/// redirected into OneDrive still answers here, and a hard-coded join would
/// measure an empty shell.
const KNOWN_ROOTS: [(&str, windows::core::GUID); 6] = [
    ("downloads", windows::Win32::UI::Shell::FOLDERID_Downloads),
    ("desktop", windows::Win32::UI::Shell::FOLDERID_Desktop),
    ("documents", windows::Win32::UI::Shell::FOLDERID_Documents),
    ("pictures", windows::Win32::UI::Shell::FOLDERID_Pictures),
    ("videos", windows::Win32::UI::Shell::FOLDERID_Videos),
    ("music", windows::Win32::UI::Shell::FOLDERID_Music),
];

/// Resolves one known folder. A folder the shell cannot resolve is `None`:
/// that machine simply does not have it.
fn known_folder(id: &windows::core::GUID) -> Option<String> {
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows::Win32::UI::Shell::{SHGetKnownFolderPath, KF_FLAG_DEFAULT};

    unsafe {
        let wide = SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, HANDLE::default()).ok()?;
        let path = wide.to_string().ok();
        // The shell allocated it; we free it whatever happened to the
        // conversion.
        CoTaskMemFree(Some(wide.0 as *const std::ffi::c_void));
        path
    }
}

/// `(name, path)` for every known folder that resolves on this machine.
pub fn known_folder_roots() -> Vec<(String, String)> {
    KNOWN_ROOTS
        .iter()
        .filter_map(|(name, id)| known_folder(id).map(|path| (name.to_string(), path)))
        .collect()
}

/// The measurement as the application runs it: the real known folders, against
/// the real profile.
pub fn scan_space(
    progress: &mut (dyn FnMut(SpaceProgress) + Send),
    cancellation: &Cancellation,
) -> Result<SpaceResult, String> {
    let profile_canon = canonical_profile_with(&system_env).map_err(|e| e.to_string())?;
    scan_space_cancellable(
        &known_folder_roots(),
        &profile_canon,
        progress,
        cancellation,
    )
}

/// The Explorer command for `path`, started by its absolute path under the
/// Windows directory (`FOLDERID_Windows`). A bare `explorer.exe` is looked up
/// in the folder of the running executable first: a portable copy started
/// from Downloads would run an `explorer.exe` planted next to it.
fn explorer_command(path: &Path, select: bool) -> Result<std::process::Command, String> {
    use std::os::windows::process::CommandExt;

    let windows = known_folder(&windows::Win32::UI::Shell::FOLDERID_Windows)
        .ok_or("could not start Explorer: the Windows directory is unknown")?;
    let mut command = std::process::Command::new(Path::new(&windows).join("explorer.exe"));
    if select {
        // One argument, comma and all, with only the path quoted: `arg` would
        // quote the whole thing when the path holds a space, and Explorer then
        // ignores `/select` and opens Documents instead.
        command.raw_arg(format!("/select,\"{}\"", path.display()));
    } else {
        command.arg(path);
    }
    Ok(command)
}

/// Opens Explorer on `path`: selecting it inside its folder for a file,
/// showing its contents for a folder.
///
/// `CREATE_NO_WINDOW`: without it a console flashes on screen for as long as
/// the process takes to hand over to the running Explorer.
pub fn launch_explorer(path: &Path, select: bool) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    explorer_command(path, select)?
        .creation_flags(CREATE_NO_WINDOW)
        // Not waited on: `explorer.exe` hands the request to the running
        // instance and exits with a non-zero code that means nothing.
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("could not start Explorer: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    /// `<tmp>/Downloads`, plus whatever the test writes into it.
    fn profile_with_downloads() -> (TempDir, std::path::PathBuf) {
        let dir = TempDir::new().unwrap();
        let downloads = dir.path().join("Downloads");
        fs::create_dir_all(&downloads).unwrap();
        (dir, downloads)
    }

    fn measure(profile: &Path, roots: &[(&str, std::path::PathBuf)]) -> SpaceResult {
        let canon = fs::canonicalize(profile).unwrap();
        let roots: Vec<(String, String)> = roots
            .iter()
            .map(|(name, path)| (name.to_string(), path.to_string_lossy().to_string()))
            .collect();
        scan_space_with(&roots, &canon, &mut |_| {})
    }

    /// Same junction helper as `scan.rs`: `mklink /J` needs no privilege, and
    /// both ends stay inside the test's own `TempDir`.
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
    fn the_largest_files_come_back_biggest_first() {
        let (dir, downloads) = profile_with_downloads();
        fs::write(downloads.join("small.bin"), vec![0u8; 10]).unwrap();
        fs::write(downloads.join("huge.bin"), vec![0u8; 900]).unwrap();
        fs::write(downloads.join("medium.bin"), vec![0u8; 100]).unwrap();

        let res = measure(dir.path(), &[("downloads", downloads)]);
        let sizes: Vec<u64> = res.files.iter().map(|f| f.bytes).collect();
        assert_eq!(sizes, vec![900, 100, 10]);
        assert!(res.files[0].path.ends_with("huge.bin"));
        // The index is the row's own position, and the only handle the front
        // end gets on the path.
        assert_eq!(
            res.files.iter().map(|f| f.index).collect::<Vec<_>>(),
            vec![0, 1, 2]
        );
        assert_eq!(res.roots.len(), 1);
        assert_eq!(res.roots[0].files, 3);
        assert_eq!(res.roots[0].bytes, 1010);
        assert!(res.skipped_roots.is_empty());
    }

    #[test]
    fn files_of_the_same_size_are_ordered_by_path() {
        let (dir, downloads) = profile_with_downloads();
        for name in ["b.bin", "a.bin", "c.bin"] {
            fs::write(downloads.join(name), vec![0u8; 50]).unwrap();
        }
        let res = measure(dir.path(), &[("downloads", downloads)]);
        let names: Vec<String> = res
            .files
            .iter()
            .map(|f| f.path.rsplit('\\').next().unwrap().to_string())
            .collect();
        assert_eq!(names, vec!["a.bin", "b.bin", "c.bin"]);
    }

    #[test]
    fn only_the_hundred_largest_files_come_back() {
        let (dir, downloads) = profile_with_downloads();
        // 120 files of distinct sizes: the twenty smallest must not survive.
        for size in 1..=120u64 {
            fs::write(
                downloads.join(format!("f{size:03}.bin")),
                vec![0u8; size as usize],
            )
            .unwrap();
        }
        let res = measure(dir.path(), &[("downloads", downloads)]);
        assert_eq!(res.files.len(), TOP_FILES);
        assert_eq!(res.files[0].bytes, 120);
        assert_eq!(res.files[TOP_FILES - 1].bytes, 21);
        // The roots still report everything, ranked or not.
        assert_eq!(res.roots[0].files, 120);
    }

    #[test]
    fn folders_stop_three_levels_below_the_root_and_never_name_the_root() {
        let (dir, downloads) = profile_with_downloads();
        let deep = downloads.join("one").join("two").join("three").join("four");
        fs::create_dir_all(&deep).unwrap();
        fs::write(deep.join("a.bin"), vec![0u8; 64]).unwrap();

        let res = measure(dir.path(), &[("downloads", downloads.clone())]);
        let paths: Vec<&str> = res.folders.iter().map(|f| f.path.as_str()).collect();
        assert!(
            !paths.contains(&downloads.to_string_lossy().as_ref()),
            "the root itself is not one of its own folders: {paths:?}"
        );
        assert!(
            paths.iter().all(|p| !p.ends_with("four")),
            "a fourth level must not be ranked: {paths:?}"
        );
        // The three levels above it each carry the file.
        assert_eq!(res.folders.len(), FOLDER_DEPTH);
        assert!(res.folders.iter().all(|f| f.bytes == 64 && f.files == 1));
        assert!(res.folders[0].path.ends_with("one"));
    }

    #[test]
    fn a_root_that_is_a_junction_outside_the_profile_is_skipped_and_named() {
        let base = TempDir::new().unwrap();
        let profile = base.path().join("profile");
        let outside = base.path().join("outside");
        fs::create_dir_all(&profile).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("precious.bin"), vec![0u8; 999]).unwrap();
        let downloads = profile.join("Downloads");
        junction(&downloads, &outside);

        let res = measure(&profile, &[("downloads", downloads)]);
        assert_eq!(res.skipped_roots, vec!["downloads".to_string()]);
        assert!(res.roots.is_empty(), "roots = {:?}", res.roots);
        assert!(res.files.is_empty(), "files = {:?}", res.files);
        assert!(outside.join("precious.bin").exists());
    }

    #[test]
    fn a_junction_under_a_root_is_not_followed() {
        let base = TempDir::new().unwrap();
        let profile = base.path().join("profile");
        let outside = base.path().join("outside");
        let downloads = profile.join("Downloads");
        fs::create_dir_all(&downloads).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(downloads.join("mine.bin"), vec![0u8; 10]).unwrap();
        fs::write(outside.join("precious.bin"), vec![0u8; 999]).unwrap();
        junction(&downloads.join("link"), &outside);

        let res = measure(&profile, &[("downloads", downloads)]);
        assert_eq!(res.files.len(), 1, "files = {:?}", res.files);
        assert!(res.files[0].path.ends_with("mine.bin"));
        assert!(
            res.files.iter().all(|f| !f.path.contains("precious")),
            "the walk crossed the junction: {:?}",
            res.files
        );
        // The junction contributes nothing to the root's own total either.
        assert_eq!(res.roots[0].bytes, 10);
        assert_eq!(res.skipped_files, 1, "the junction is reported as skipped");
    }

    /// Built, never spawned: the program is the Windows directory's own
    /// `explorer.exe`, not a name the loader would first look up beside the
    /// running executable.
    #[test]
    fn explorer_is_started_by_its_absolute_path() {
        for select in [true, false] {
            let command = explorer_command(Path::new(r"C:\Users\x\file.bin"), select).unwrap();
            let program = Path::new(command.get_program());
            assert!(program.is_absolute(), "{}", program.display());
            assert!(program.is_file(), "{}", program.display());
            assert_eq!(
                program.file_name().unwrap().to_ascii_lowercase(),
                "explorer.exe"
            );
        }
    }

    /// The tag decision of the walk. Tags from `winnt.h`: only the name
    /// surrogates (bit 29) redirect; a OneDrive placeholder is its own data.
    #[test]
    fn only_a_reparse_tag_that_names_another_place_is_refused() {
        const MOUNT_POINT: u32 = 0xA000_0003;
        const SYMLINK: u32 = 0xA000_000C;
        const CLOUD: u32 = 0x9000_001A;
        const CLOUD_3: u32 = 0x9000_301A;
        const DEDUP: u32 = 0x8000_0013;
        const WOF: u32 = 0x8000_0017;
        const ARCHIVE: u32 = 0x0000_0020;
        let reparse = FILE_ATTRIBUTE_REPARSE_POINT;
        let probe = |tag, allocated| move || Some(OnDisk { tag, allocated });

        assert_eq!(
            footprint(ARCHIVE, 900, || panic!("a plain file is never probed")),
            Footprint::Local(900)
        );
        assert_eq!(
            footprint(reparse | FILE_ATTRIBUTE_DIRECTORY, 0, probe(MOUNT_POINT, 0)),
            Footprint::Redirect
        );
        assert_eq!(
            footprint(reparse, 900, probe(SYMLINK, 0)),
            Footprint::Redirect
        );
        for tag in [CLOUD, CLOUD_3, DEDUP, WOF] {
            assert_eq!(
                footprint(reparse, 900, probe(tag, 4096)),
                Footprint::Local(900),
                "tag {tag:#010x} is the data of its own path"
            );
        }
        // Online only: what it occupies here, not its logical size.
        assert_eq!(
            footprint(
                reparse | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS,
                900,
                probe(CLOUD, 0)
            ),
            Footprint::Local(0)
        );
        assert_eq!(
            footprint(FILE_ATTRIBUTE_OFFLINE, 900, probe(0, 512)),
            Footprint::Local(512)
        );
        // A tag that cannot be read is never taken for a cloud folder.
        assert_eq!(footprint(reparse, 900, || None), Footprint::Unreadable);
    }

    /// The probe on real disk: a junction answers with its own mount-point
    /// tag, never its target's, and the root check refuses it.
    #[test]
    fn a_junction_is_read_as_a_mount_point_without_being_followed() {
        let dir = TempDir::new().unwrap();
        let target = dir.path().join("target");
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("big.bin"), vec![0u8; 4096]).unwrap();
        let link = dir.path().join("link");
        junction(&link, &target);

        assert_eq!(on_disk(&link).unwrap().tag, 0xA000_0003);
        let plain = on_disk(&target.join("big.bin")).unwrap();
        assert_eq!(plain.tag, 0);
        assert!(plain.allocated >= 4096, "allocated = {}", plain.allocated);

        let canon = fs::canonicalize(dir.path()).unwrap();
        assert_eq!(
            space_root(&link.to_string_lossy(), &canon),
            Containment::Refused
        );
        assert_eq!(
            space_root(&target.to_string_lossy(), &canon),
            Containment::Walkable
        );
    }

    /// Ancestors are judged by where they resolve: a junction above a root
    /// that leads out of the profile refuses it; one that stays inside does
    /// not, because a read-only measurement loses nothing to it.
    #[test]
    fn a_root_below_a_junction_is_judged_by_where_it_resolves() {
        let base = TempDir::new().unwrap();
        let profile = base.path().join("profile");
        let outside = base.path().join("outside");
        let inside = profile.join("real");
        fs::create_dir_all(inside.join("Docs")).unwrap();
        fs::create_dir_all(outside.join("Docs")).unwrap();
        junction(&profile.join("away"), &outside);
        junction(&profile.join("here"), &inside);
        let canon = fs::canonicalize(&profile).unwrap();

        let away = profile.join("away").join("Docs");
        let here = profile.join("here").join("Docs");
        assert_eq!(
            space_root(&away.to_string_lossy(), &canon),
            Containment::Refused
        );
        assert_eq!(
            space_root(&here.to_string_lossy(), &canon),
            Containment::Walkable
        );
    }

    #[test]
    fn a_root_that_is_absent_is_skipped_without_a_word() {
        let (dir, downloads) = profile_with_downloads();
        let absent = dir.path().join("Music");
        let res = measure(dir.path(), &[("downloads", downloads), ("music", absent)]);
        assert_eq!(res.roots.len(), 1);
        assert_eq!(res.roots[0].name, "downloads");
        assert!(res.skipped_roots.is_empty());
    }

    #[test]
    fn progress_fires_once_per_root_with_a_running_total() {
        let (dir, downloads) = profile_with_downloads();
        let desktop = dir.path().join("Desktop");
        fs::create_dir_all(&desktop).unwrap();
        fs::write(downloads.join("a.bin"), vec![0u8; 100]).unwrap();
        fs::write(desktop.join("b.bin"), vec![0u8; 50]).unwrap();

        let canon = fs::canonicalize(dir.path()).unwrap();
        let roots = vec![
            (
                "downloads".to_string(),
                downloads.to_string_lossy().to_string(),
            ),
            ("desktop".to_string(), desktop.to_string_lossy().to_string()),
        ];
        let mut steps: Vec<SpaceProgress> = Vec::new();
        scan_space_with(&roots, &canon, &mut |step| steps.push(step));

        assert_eq!(steps.len(), 2);
        assert!(steps.iter().all(|s| s.total == 2));
        assert_eq!(steps[0].done, 1);
        assert_eq!(steps[1].done, 2);
        assert_eq!(steps[1].total_bytes, 150, "the total is cumulative");
    }

    #[test]
    fn a_cancelled_measurement_stops_and_returns_nothing() {
        let (dir, downloads) = profile_with_downloads();
        for index in 0..20 {
            fs::write(downloads.join(format!("{index}.bin")), vec![0u8; 10]).unwrap();
        }
        let canon = fs::canonicalize(dir.path()).unwrap();
        let path = downloads.to_string_lossy().to_string();
        let cancelled = Cancellation::default();
        cancelled.cancel();

        let walked = walk_root_until("downloads", &path, &canon, &cancelled);
        assert_eq!(walked.files, 0, "the walk stops at its next entry");
        let roots = vec![("downloads".to_string(), path)];
        assert_eq!(
            scan_space_cancellable(&roots, &canon, &mut |_| {}, &cancelled).unwrap_err(),
            CANCELLED
        );
        let complete =
            scan_space_cancellable(&roots, &canon, &mut |_| {}, &Cancellation::default()).unwrap();
        assert_eq!(complete.roots[0].files, 20);
    }
}
