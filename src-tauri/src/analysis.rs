//! A scan's stable handles, paged paths and unique selection totals.
//! Paths stay here; the webview receives summaries and at most one bounded page.
use crate::scan::ScanResult;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

pub const STALE_ANALYSIS: &str = "stale-analysis";
pub const PAGE_SIZE: usize = 100;

#[derive(Debug, Default, PartialEq, Eq, Serialize)]
pub struct SelectionTotals {
    pub file_count: u64,
    pub total_bytes: u64,
    pub by_rule: HashMap<String, u64>,
}

/// Shared paths can appear in several community rules. Count their union,
/// using sizes captured by the walk, without performing another disk query.
pub fn unique_totals<'a>(results: impl IntoIterator<Item = &'a ScanResult>) -> SelectionTotals {
    let mut files: HashMap<String, (String, u64)> = HashMap::new();
    let mut totals = SelectionTotals::default();
    for result in results {
        if result.paths.is_empty() {
            // The Recycle Bin has aggregate figures and no individual paths.
            totals.file_count += result.file_count;
            totals.total_bytes += result.total_bytes;
            *totals.by_rule.entry(result.rule_id.clone()).or_default() += result.total_bytes;
        } else {
            for (path, bytes) in result.paths.iter().zip(&result.path_bytes) {
                let key = path.replace('/', "\\").to_lowercase();
                // Concurrent walks may see a growing file at different sizes.
                // Retain one estimate, never add both observations.
                files
                    .entry(key)
                    .and_modify(|(_, size)| *size = (*size).max(*bytes))
                    .or_insert((result.rule_id.clone(), *bytes));
            }
        }
    }
    totals.file_count += files.len() as u64;
    for (id, bytes) in files.into_values() {
        totals.total_bytes += bytes;
        *totals.by_rule.entry(id).or_default() += bytes;
    }
    totals
}

#[derive(Debug, Serialize)]
pub struct ScanSummary {
    pub scan_id: u64,
    pub rule_id: String,
    pub file_count: u64,
    pub total_bytes: u64,
    pub skipped: u32,
    pub cached: bool,
    pub path_count: usize,
    /// Kept empty in the summary. Details come exclusively from scan_paths.
    pub paths: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct PathRow {
    pub index: usize,
    pub path: String,
    pub bytes: u64,
}

#[derive(Debug, Serialize)]
pub struct PathPage {
    pub total: usize,
    pub offset: usize,
    pub rows: Vec<PathRow>,
}

#[derive(Default)]
struct Snapshot {
    id: u64,
    revision: u64,
    results: Vec<ScanResult>,
}

#[derive(Clone, Default)]
pub struct LastPaths(Arc<Mutex<Snapshot>>);

impl LastPaths {
    pub fn record(&self, results: Vec<ScanResult>, revision: u64) -> Vec<ScanSummary> {
        let mut snapshot = self.0.lock().unwrap_or_else(|e| e.into_inner());
        snapshot.id += 1;
        snapshot.revision = revision;
        snapshot.results = results;
        snapshot
            .results
            .iter()
            .map(|result| ScanSummary {
                scan_id: snapshot.id,
                rule_id: result.rule_id.clone(),
                file_count: result.file_count,
                total_bytes: result.total_bytes,
                skipped: result.skipped,
                cached: result.cached,
                path_count: result.paths.len(),
                paths: Vec::new(),
            })
            .collect()
    }

    pub fn id(&self) -> u64 {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).id
    }

    /// Forgets every path. Called when the engine switches between the real
    /// profile and a sandbox: an index into the other world's last analysis
    /// would otherwise resolve to one of its paths, and a sandbox file lives
    /// under the real `%TEMP%`, so it would fold into a valid pattern and land
    /// in the user's real `exclusions.toml`. The revision bump in
    /// `enter_sandbox`/`leave_sandbox` already refuses the old `scan_id`; this
    /// keeps the paths themselves from outliving the switch.
    pub fn clear(&self) {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .results
            .clear();
    }

    fn check(snapshot: &Snapshot, id: u64, revision: u64) -> Result<(), String> {
        if id == 0 || snapshot.id != id || snapshot.revision != revision {
            Err(STALE_ANALYSIS.to_string())
        } else {
            Ok(())
        }
    }

    pub fn validate(&self, id: u64, revision: u64) -> Result<(), String> {
        Self::check(
            &self.0.lock().unwrap_or_else(|e| e.into_inner()),
            id,
            revision,
        )
    }

    pub fn path_at(&self, rule_id: &str, index: usize) -> Option<String> {
        let snapshot = self.0.lock().unwrap_or_else(|e| e.into_inner());
        snapshot
            .results
            .iter()
            .find(|r| r.rule_id == rule_id)?
            .paths
            .get(index)
            .cloned()
    }

    pub fn page(
        &self,
        id: u64,
        revision: u64,
        rule_id: &str,
        offset: usize,
    ) -> Result<PathPage, String> {
        let snapshot = self.0.lock().unwrap_or_else(|e| e.into_inner());
        Self::check(&snapshot, id, revision)?;
        let result = snapshot
            .results
            .iter()
            .find(|r| r.rule_id == rule_id)
            .ok_or("unknown-scan-rule")?;
        if offset > result.paths.len() {
            return Err("invalid-page-offset".to_string());
        }
        let rows = result
            .paths
            .iter()
            .zip(&result.path_bytes)
            .enumerate()
            .skip(offset)
            .take(PAGE_SIZE)
            .map(|(index, (path, bytes))| PathRow {
                index,
                path: path.clone(),
                bytes: *bytes,
            })
            .collect();
        Ok(PathPage {
            total: result.paths.len(),
            offset,
            rows,
        })
    }

    pub fn totals(
        &self,
        id: u64,
        revision: u64,
        rule_ids: &[String],
    ) -> Result<SelectionTotals, String> {
        let snapshot = self.0.lock().unwrap_or_else(|e| e.into_inner());
        Self::check(&snapshot, id, revision)?;
        let ids: HashSet<&str> = rule_ids.iter().map(String::as_str).collect();
        if ids
            .iter()
            .any(|id| !snapshot.results.iter().any(|r| &r.rule_id == id))
        {
            return Err("unknown-scan-rule".to_string());
        }
        Ok(unique_totals(
            snapshot
                .results
                .iter()
                .filter(|r| ids.contains(r.rule_id.as_str())),
        ))
    }
}

#[tauri::command]
pub async fn scan_paths(
    state: tauri::State<'_, crate::commands::SandboxState>,
    last: tauri::State<'_, LastPaths>,
    scan_id: u64,
    rule_id: String,
    offset: usize,
) -> Result<PathPage, String> {
    let state = state.inner().clone();
    let last = last.inner().clone();
    crate::commands::blocking(move || last.page(scan_id, state.revision(), &rule_id, offset)).await
}

#[tauri::command]
pub async fn scan_selection(
    state: tauri::State<'_, crate::commands::SandboxState>,
    last: tauri::State<'_, LastPaths>,
    scan_id: u64,
    rule_ids: Vec<String>,
) -> Result<SelectionTotals, String> {
    let state = state.inner().clone();
    let last = last.inner().clone();
    crate::commands::blocking(move || last.totals(scan_id, state.revision(), &rule_ids)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn real_adobe_rules_and_cli_count_the_shared_cache_once() {
        use crate::rules::embedded_rules;
        use crate::winapp2::{convert_with, detected_rules_with};
        let temp = tempfile::tempdir().unwrap();
        let root = crate::sandbox::Fixture::strip_verbatim(&temp.path().canonicalize().unwrap());
        let lookup = |name: &str| match name {
            "USERPROFILE" => Some(root.to_string_lossy().into_owned()),
            "APPDATA" => Some(root.join("AppData/Roaming").to_string_lossy().into_owned()),
            "LOCALAPPDATA" => Some(root.join("AppData/Local").to_string_lossy().into_owned()),
            "TEMP" => Some(
                root.join("AppData/Local/Temp")
                    .to_string_lossy()
                    .into_owned(),
            ),
            _ => None,
        };
        let path = root.join("AppData/Roaming/Adobe/Common/PTX/shared.tmp");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, vec![0; 1024]).unwrap();
        let native = embedded_rules().unwrap();
        let (converted, _) = convert_with(
            include_str!("../third_party/winapp2/Winapp2.ini"),
            &native,
            &lookup,
        );
        let rules: Vec<_> = detected_rules_with(converted, &|_| true, &|_| true)
            .into_iter()
            .filter(|r| r.label == "Adobe After Effects" || r.label == "Adobe Premiere Pro")
            .collect();
        assert_eq!(rules.len(), 2);
        let measured: Vec<_> = rules
            .into_iter()
            .map(|rule| {
                let scan = crate::scan::scan_rule_with_api(&rule, &lookup, &|| Ok((0, 0))).unwrap();
                assert_eq!(scan.total_bytes, 1024);
                (rule, scan)
            })
            .collect();
        let cli = crate::cli::build_report(&measured, 0, "2026-10-01T00:00:00Z");
        assert_eq!(cli.totals.bytes, 1024);
        assert_eq!(cli.totals.files, 1);
        let snapshot = LastPaths::default();
        snapshot.record(measured.iter().map(|(_, r)| r.clone()).collect(), 0);
        for ids in [
            vec![measured[0].0.id.clone()],
            vec![measured[1].0.id.clone()],
            measured.iter().map(|(r, _)| r.id.clone()).collect(),
        ] {
            let total = snapshot.totals(1, 0, &ids).unwrap();
            assert_eq!(total.total_bytes, 1024);
            assert_eq!(total.file_count, 1);
            assert_eq!(total.by_rule.values().sum::<u64>(), 1024);
        }
    }
    fn measured(id: &str, paths: &[(&str, u64)]) -> ScanResult {
        ScanResult {
            rule_id: id.into(),
            file_count: paths.len() as u64,
            total_bytes: paths.iter().map(|(_, bytes)| bytes).sum(),
            paths: paths.iter().map(|(path, _)| path.to_string()).collect(),
            path_bytes: paths.iter().map(|(_, bytes)| *bytes).collect(),
            skipped: 0,
            cached: false,
        }
    }

    #[test]
    fn any_selection_counts_a_shared_file_once() {
        let state = LastPaths::default();
        let summary = state.record(
            vec![
                measured("a", &[(r"C:\cache\shared", 1024)]),
                measured("b", &[(r"c:\CACHE\shared", 1024), (r"C:\cache\only-b", 7)]),
            ],
            4,
        );
        assert!(summary.iter().all(|r| r.paths.is_empty()));
        let id = summary[0].scan_id;
        for (ids, expected) in [
            (vec!["a"], 1024),
            (vec!["b"], 1031),
            (vec!["a", "b"], 1031),
            (vec!["a", "a"], 1024),
            (vec![], 0),
        ] {
            assert_eq!(
                state
                    .totals(
                        id,
                        4,
                        &ids.into_iter().map(String::from).collect::<Vec<_>>()
                    )
                    .unwrap()
                    .total_bytes,
                expected
            );
        }
    }

    #[test]
    fn pages_keep_indices_and_refuse_old_scans_and_revisions() {
        let paths: Vec<_> = (0..251).map(|i| format!(r"C:\cache\{i}")).collect();
        let state = LastPaths::default();
        state.record(
            vec![measured(
                "a",
                &paths.iter().map(|s| (s.as_str(), 5)).collect::<Vec<_>>(),
            )],
            2,
        );
        let page = state.page(1, 2, "a", 100).unwrap();
        assert_eq!(page.rows.len(), PAGE_SIZE);
        assert_eq!(page.rows[0].index, 100);
        assert_eq!(page.rows[0].path, paths[100]);
        assert_eq!(state.page(1, 2, "a", 200).unwrap().rows.len(), 51);
        assert!(state.page(1, 2, "a", usize::MAX).is_err());
        assert!(state.page(1, 3, "a", 0).is_err());
        state.record(vec![measured("b", &[])], 2);
        assert!(state.page(1, 2, "a", 0).is_err());
        assert!(state.path_at("a", 0).is_none());
    }
}
