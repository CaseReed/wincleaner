//! IPC for read-only Space navigation. Only generation-bound row indices enter.
use crate::cancellation::{Cancellation, Operation};
use crate::commands::{blocking, operation_lock, sandbox_status_of, SandboxState};
use crate::rules::{canonical_profile_with, system_env};
use crate::scan::Containment;
use crate::space::{
    launch_explorer, scan_space, scan_space_cancellable, space_root, SpaceProgress, SpaceResult,
};
use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::Emitter;

pub const SPACE_IN_SANDBOX: &str =
    "The Space screen is unavailable while the sandbox is active: it measures your real \
     Downloads, Desktop, Documents, Pictures, Videos and Music folders, which no sandbox \
     stands in for. Leave the sandbox to use it.";
const STALE_SPACE: &str = "This measurement is stale: measure again.";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RevealKind {
    File,
    Folder,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExploreKind {
    Overview,
    Root,
    Folder,
}

#[derive(Default)]
struct Snapshot {
    generation: u64,
    revision: u64,
    overview: Option<SpaceResult>,
    current: Option<SpaceResult>,
}

/// At most two bounded rankings are retained, rather than every visited folder.
#[derive(Clone, Default)]
pub struct LastSpace(Arc<Mutex<Snapshot>>);

impl LastSpace {
    fn record_overview(&self, mut result: SpaceResult, revision: u64) -> SpaceResult {
        let mut snapshot = self.0.lock().unwrap_or_else(|e| e.into_inner());
        snapshot.generation += 1;
        snapshot.revision = revision;
        result.scan_id = snapshot.generation;
        snapshot.overview = Some(result.clone());
        snapshot.current = Some(result.clone());
        result
    }

    fn checked(snapshot: &Snapshot, scan_id: u64, revision: u64) -> Result<&SpaceResult, String> {
        if scan_id == 0 || scan_id != snapshot.generation || revision != snapshot.revision {
            return Err(STALE_SPACE.to_string());
        }
        snapshot
            .current
            .as_ref()
            .ok_or_else(|| STALE_SPACE.to_string())
    }

    // The command's own arguments plus the profile, progress and stop
    // signal it is run with; a struct would only rename them.
    #[allow(clippy::too_many_arguments)]
    fn explore_with(
        &self,
        scan_id: u64,
        revision: u64,
        kind: ExploreKind,
        index: usize,
        profile: &Path,
        progress: &mut (dyn FnMut(SpaceProgress) + Send),
        cancellation: &Cancellation,
    ) -> Result<SpaceResult, String> {
        let (overview, target) = {
            let snapshot = self.0.lock().unwrap_or_else(|e| e.into_inner());
            let current = Self::checked(&snapshot, scan_id, revision)?;
            let target = match kind {
                ExploreKind::Overview if index == 0 => None,
                ExploreKind::Overview => return Err("Unknown overview index".to_string()),
                ExploreKind::Root => Some(
                    current
                        .roots
                        .get(index)
                        .map(|r| (r.name.clone(), r.path.clone()))
                        .ok_or_else(|| "Unknown root index: measure again".to_string())?,
                ),
                ExploreKind::Folder => Some(
                    current
                        .folders
                        .get(index)
                        .map(|f| {
                            (
                                Path::new(&f.path)
                                    .file_name()
                                    .unwrap_or_default()
                                    .to_string_lossy()
                                    .to_string(),
                                f.path.clone(),
                            )
                        })
                        .ok_or_else(|| "Unknown folder index: measure again".to_string())?,
                ),
            };
            (
                snapshot
                    .overview
                    .as_ref()
                    .expect("current snapshot has an overview")
                    .clone(),
                target,
            )
        };
        let mut result = if let Some(target) = target {
            // `is_dir` is false for a junction or a directory symbolic link;
            // the walk's own `space_root` then rechecks the tag and the
            // profile, so a cloud folder can be explored and a redirection
            // cannot.
            if !std::fs::symlink_metadata(&target.1).is_ok_and(|md| md.is_dir()) {
                return Err("This folder can no longer be measured: measure again".to_string());
            }
            // A cancelled walk returns before the generation moves: the
            // previous measurement stays the one the rows refer to.
            let mut local = scan_space_cancellable(&[target], profile, progress, cancellation)?;
            let scope = local.roots.pop().ok_or_else(|| {
                "This folder can no longer be measured: measure again".to_string()
            })?;
            // The root selector keeps the initial overview's stable order.
            local.roots = overview.roots;
            local.scope = Some(scope);
            local
        } else {
            overview
        };
        let mut snapshot = self.0.lock().unwrap_or_else(|e| e.into_inner());
        Self::checked(&snapshot, scan_id, revision)?;
        snapshot.generation += 1;
        result.scan_id = snapshot.generation;
        snapshot.current = Some(result.clone());
        Ok(result)
    }

    fn path_at(
        &self,
        scan_id: u64,
        revision: u64,
        kind: RevealKind,
        index: usize,
    ) -> Result<PathBuf, String> {
        let snapshot = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let current = Self::checked(&snapshot, scan_id, revision)?;
        let path = match kind {
            RevealKind::File => current.files.get(index).map(|f| &f.path),
            RevealKind::Folder => current.folders.get(index).map(|f| &f.path),
        }
        .ok_or_else(|| format!("no row #{index} in the last measurement: measure again"))?;
        Ok(PathBuf::from(path))
    }
}

fn check_profile(state: &SandboxState) -> Result<(), String> {
    if sandbox_status_of(state).is_some() {
        return Err(SPACE_IN_SANDBOX.to_string());
    }
    Ok(())
}

pub fn space_scan_in(
    state: &SandboxState,
    last: &LastSpace,
    progress: &mut (dyn FnMut(SpaceProgress) + Send),
    cancellation: &Cancellation,
) -> Result<SpaceResult, String> {
    let _operation = operation_lock(state)?;
    check_profile(state)?;
    let result = scan_space(progress, cancellation)?;
    Ok(last.record_overview(result, state.revision()))
}

/// Registers `operation_id` with `cancel_operation`, like `scan` and `clean`.
/// Optional: a caller that sends none gets a measurement nobody can stop.
fn register(
    state: &SandboxState,
    operation_id: Option<String>,
) -> Result<(Option<Operation>, Cancellation), String> {
    let operation = operation_id
        .map(|id| state.cancellations.start(id))
        .transpose()?;
    let cancellation = operation
        .as_ref()
        .map(|operation| operation.cancellation.clone())
        .unwrap_or_default();
    Ok((operation, cancellation))
}

/// Recheck the on-disk path before Explorer receives it: a known row may have
/// become a junction, or a folder a file Explorer would open, after its
/// measurement. `is_file`/`is_dir` are false for a symbolic link or a junction;
/// `space_root` applies the walk's own tag rule, so a OneDrive placeholder can
/// be revealed. The launcher stays injected in tests.
fn reveal_with(
    path: &Path,
    kind: RevealKind,
    profile: &Path,
    launch: &dyn Fn(&Path, bool) -> Result<(), String>,
) -> Result<(), String> {
    let md = std::fs::symlink_metadata(path)
        .map_err(|_| format!("\"{}\" no longer exists or cannot be read", path.display()))?;
    let expected_kind = match kind {
        RevealKind::File => md.is_file(),
        RevealKind::Folder => md.is_dir(),
    };
    if !expected_kind
        || !matches!(
            space_root(&path.to_string_lossy(), profile),
            Containment::Walkable
        )
    {
        return Err("This path can no longer be opened safely: measure again".to_string());
    }
    launch(path, kind == RevealKind::File)
}

#[tauri::command]
pub async fn space_scan(
    app: tauri::AppHandle,
    state: tauri::State<'_, SandboxState>,
    last: tauri::State<'_, LastSpace>,
    operation_id: Option<String>,
) -> Result<SpaceResult, String> {
    let state = state.inner().clone();
    let last = last.inner().clone();
    let (operation, cancellation) = register(&state, operation_id)?;
    blocking(move || {
        let _operation = operation;
        space_scan_in(
            &state,
            &last,
            &mut |step| {
                let _ = app.emit("space-progress", step);
            },
            &cancellation,
        )
    })
    .await
}

#[tauri::command]
pub async fn space_explore(
    app: tauri::AppHandle,
    state: tauri::State<'_, SandboxState>,
    last: tauri::State<'_, LastSpace>,
    scan_id: u64,
    kind: ExploreKind,
    index: usize,
    operation_id: Option<String>,
) -> Result<SpaceResult, String> {
    let state = state.inner().clone();
    let last = last.inner().clone();
    let (operation, cancellation) = register(&state, operation_id)?;
    blocking(move || {
        let _registration = operation;
        let _operation = operation_lock(&state)?;
        check_profile(&state)?;
        let profile = canonical_profile_with(&system_env).map_err(|e| e.to_string())?;
        last.explore_with(
            scan_id,
            state.revision(),
            kind,
            index,
            &profile,
            &mut |step| {
                let _ = app.emit("space-progress", step);
            },
            &cancellation,
        )
    })
    .await
}

#[tauri::command]
pub async fn space_reveal(
    state: tauri::State<'_, SandboxState>,
    last: tauri::State<'_, LastSpace>,
    scan_id: u64,
    kind: RevealKind,
    index: usize,
) -> Result<(), String> {
    let state = state.inner().clone();
    let last = last.inner().clone();
    blocking(move || {
        let _operation = operation_lock(&state)?;
        check_profile(&state)?;
        let path = last.path_at(scan_id, state.revision(), kind, index)?;
        let profile = canonical_profile_with(&system_env).map_err(|e| e.to_string())?;
        reveal_with(&path, kind, &profile, &launch_explorer)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::{enter_sandbox, leave_sandbox, OPERATION_IN_PROGRESS};
    use crate::space::scan_space_with;
    use std::fs;
    use tempfile::TempDir;

    fn fixture() -> (TempDir, PathBuf, Vec<(String, String)>) {
        let dir = TempDir::new().unwrap();
        let profile = fs::canonicalize(dir.path()).unwrap();
        let downloads = dir.path().join("Downloads");
        let pictures = dir.path().join("Pictures");
        fs::create_dir_all(downloads.join("small").join("deep")).unwrap();
        fs::create_dir_all(&pictures).unwrap();
        for index in 0..101 {
            let folder = pictures.join(format!("large-{index}"));
            fs::create_dir_all(&folder).unwrap();
            fs::write(folder.join("large.bin"), vec![0; 200]).unwrap();
        }
        fs::write(
            downloads.join("small").join("deep").join("local.bin"),
            vec![0; 10],
        )
        .unwrap();
        let roots = vec![
            ("downloads".into(), downloads.to_string_lossy().into_owned()),
            ("pictures".into(), pictures.to_string_lossy().into_owned()),
        ];
        (dir, profile, roots)
    }

    #[test]
    fn opening_a_root_and_discovered_folder_returns_its_own_ranking() {
        let (_dir, profile, roots) = fixture();
        let last = LastSpace::default();
        let overview = last.record_overview(scan_space_with(&roots, &profile, &mut |_| {}), 0);
        assert_eq!(overview.files.len(), crate::space::TOP_FILES);
        assert_eq!(overview.folders.len(), crate::space::TOP_FOLDERS);
        assert!(overview.folders.iter().all(|f| !f.path.ends_with("small")));
        assert!(overview
            .files
            .iter()
            .all(|f| !f.path.ends_with("local.bin")));
        let local = last
            .explore_with(
                overview.scan_id,
                0,
                ExploreKind::Root,
                0,
                &profile,
                &mut |_| {},
                &Cancellation::default(),
            )
            .unwrap();
        assert_eq!(local.files.len(), 1);
        assert!(local.files[0].path.ends_with("local.bin"));
        assert_eq!(local.scope.as_ref().unwrap().bytes, 10);
        assert_eq!(local.roots, overview.roots);
        let nested = last
            .explore_with(
                local.scan_id,
                0,
                ExploreKind::Folder,
                0,
                &profile,
                &mut |_| {},
                &Cancellation::default(),
            )
            .unwrap();
        assert!(nested.scope.as_ref().unwrap().path.ends_with("small"));
        assert_eq!(nested.files[0].bytes, 10);
        let restored = last
            .explore_with(
                nested.scan_id,
                0,
                ExploreKind::Overview,
                0,
                &profile,
                &mut |_| {},
                &Cancellation::default(),
            )
            .unwrap();
        assert!(restored.scope.is_none());
        assert_eq!(restored.files, overview.files);
        assert_ne!(restored.scan_id, overview.scan_id);
    }

    #[test]
    fn old_generations_and_wrong_indices_cannot_reveal_or_explore_new_rows() {
        let (_dir, profile, roots) = fixture();
        let last = LastSpace::default();
        let first = last.record_overview(scan_space_with(&roots, &profile, &mut |_| {}), 3);
        assert!(last
            .path_at(first.scan_id, 3, RevealKind::File, 999)
            .is_err());
        assert!(last
            .explore_with(
                first.scan_id,
                3,
                ExploreKind::Root,
                999,
                &profile,
                &mut |_| {},
                &Cancellation::default(),
            )
            .is_err());
        let second = last
            .explore_with(
                first.scan_id,
                3,
                ExploreKind::Root,
                0,
                &profile,
                &mut |_| {},
                &Cancellation::default(),
            )
            .unwrap();
        assert_eq!(
            last.path_at(first.scan_id, 3, RevealKind::File, 0)
                .unwrap_err(),
            STALE_SPACE
        );
        assert_eq!(
            last.path_at(second.scan_id, 4, RevealKind::File, 0)
                .unwrap_err(),
            STALE_SPACE
        );
        assert!(last
            .explore_with(
                first.scan_id,
                3,
                ExploreKind::Root,
                0,
                &profile,
                &mut |_| {},
                &Cancellation::default(),
            )
            .is_err());
        assert!(last
            .path_at(second.scan_id, 3, RevealKind::File, 0)
            .unwrap()
            .ends_with("local.bin"));
    }

    fn junction(link: &Path, target: &Path) {
        let output = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn a_discovered_folder_replaced_by_a_junction_is_never_explored_or_revealed() {
        let (_dir, profile, roots) = fixture();
        let outside = TempDir::new().unwrap();
        fs::write(outside.path().join("private.bin"), vec![0; 500]).unwrap();
        let last = LastSpace::default();
        let result = last.record_overview(scan_space_with(&roots, &profile, &mut |_| {}), 0);
        let result = last
            .explore_with(
                result.scan_id,
                0,
                ExploreKind::Root,
                0,
                &profile,
                &mut |_| {},
                &Cancellation::default(),
            )
            .unwrap();
        let original = PathBuf::from(&roots[0].1).join("small");
        fs::rename(&original, PathBuf::from(&roots[0].1).join("saved")).unwrap();
        junction(&original, outside.path());
        assert!(last
            .explore_with(
                result.scan_id,
                0,
                ExploreKind::Folder,
                0,
                &profile,
                &mut |_| {},
                &Cancellation::default(),
            )
            .is_err());
        assert!(
            reveal_with(&original, RevealKind::Folder, &profile, &|_, _| panic!(
                "must never launch"
            ))
            .is_err()
        );
        assert!(outside.path().join("private.bin").exists());
    }

    #[test]
    fn revealing_selects_a_file_and_opens_a_folder_but_refuses_missing_paths() {
        let (dir, profile, roots) = fixture();
        let file = dir
            .path()
            .join("Downloads")
            .join("small")
            .join("deep")
            .join("local.bin");
        let seen = Mutex::new(Vec::new());
        let launch = |path: &Path, select| {
            seen.lock().unwrap().push((path.to_path_buf(), select));
            Ok(())
        };
        reveal_with(&file, RevealKind::File, &profile, &launch).unwrap();
        reveal_with(
            Path::new(&roots[0].1),
            RevealKind::Folder,
            &profile,
            &launch,
        )
        .unwrap();
        fs::remove_file(&file).unwrap();
        assert!(reveal_with(&file, RevealKind::File, &profile, &launch)
            .unwrap_err()
            .contains("no longer exists"));
        let seen = seen.into_inner().unwrap();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0], (file, true));
        assert_eq!(seen[1], (PathBuf::from(&roots[0].1), false));
    }

    /// A Folder row that has since become a file is not handed to Explorer,
    /// which would open it rather than show it; the reverse is refused too.
    #[test]
    fn a_row_whose_kind_changed_on_disk_is_never_revealed() {
        let (dir, profile, _roots) = fixture();
        let folder = dir.path().join("Downloads").join("small");
        let file = folder.join("deep").join("local.bin");
        let never = |_: &Path, _| -> Result<(), String> { panic!("must never launch") };
        assert!(reveal_with(&file, RevealKind::Folder, &profile, &never).is_err());
        assert!(reveal_with(&folder, RevealKind::File, &profile, &never).is_err());
    }

    #[test]
    fn space_refuses_to_measure_while_a_sandbox_is_active() {
        let state = SandboxState::default();
        enter_sandbox(&state).unwrap();
        assert_eq!(
            space_scan_in(
                &state,
                &LastSpace::default(),
                &mut |_| {},
                &Cancellation::default()
            )
            .unwrap_err(),
            SPACE_IN_SANDBOX
        );
        assert_eq!(check_profile(&state).unwrap_err(), SPACE_IN_SANDBOX);
        leave_sandbox(&state).unwrap();
    }

    #[test]
    fn a_space_measurement_refuses_a_conflicting_operation() {
        let state = SandboxState::default();
        let _operation = operation_lock(&state).unwrap();
        assert_eq!(
            space_scan_in(
                &state,
                &LastSpace::default(),
                &mut |_| {},
                &Cancellation::default()
            )
            .unwrap_err(),
            OPERATION_IN_PROGRESS
        );
    }

    /// Leaving a folder mid-measurement cancels it; the rows on screen still
    /// belong to the last complete measurement and stay usable.
    #[test]
    fn a_cancelled_exploration_keeps_the_previous_measurement() {
        let (_dir, profile, roots) = fixture();
        let last = LastSpace::default();
        let overview = last.record_overview(scan_space_with(&roots, &profile, &mut |_| {}), 0);
        let cancelled = Cancellation::default();
        cancelled.cancel();
        assert_eq!(
            last.explore_with(
                overview.scan_id,
                0,
                ExploreKind::Root,
                0,
                &profile,
                &mut |_| {},
                &cancelled,
            )
            .unwrap_err(),
            crate::cancellation::CANCELLED
        );
        assert!(last
            .path_at(overview.scan_id, 0, RevealKind::Folder, 0)
            .is_ok());
        let local = last
            .explore_with(
                overview.scan_id,
                0,
                ExploreKind::Root,
                0,
                &profile,
                &mut |_| {},
                &Cancellation::default(),
            )
            .unwrap();
        assert_eq!(local.scan_id, overview.scan_id + 1);
    }

    #[test]
    fn an_operation_id_registers_the_measurement_for_cancel_operation() {
        let state = SandboxState::default();
        let (operation, cancellation) = register(&state, Some("space-1".into())).unwrap();
        assert!(operation.is_some());
        assert!(state.cancellations.cancel("space-1"));
        assert!(cancellation.is_cancelled());
        assert_eq!(
            register(&state, Some("space-2".into())).err().unwrap(),
            OPERATION_IN_PROGRESS
        );
        drop(operation);
        let (none, uncancelled) = register(&state, None).unwrap();
        assert!(none.is_none() && !uncancelled.is_cancelled());
    }
}
