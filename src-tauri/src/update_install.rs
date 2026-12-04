//! Download and install an update, and only after the user has confirmed it.
//!
//! `update.rs` tells the user that a newer release exists. This module runs
//! once they have confirmed, in Settings, that they want it installed: nothing
//! here is ever called from the startup check. It goes through
//! `tauri-plugin-updater`, whose minisign verification against the public key
//! in `tauri.conf.json` cannot be turned off, and `requireSignedVersion` makes
//! the version signed into the package match the one the manifest announces
//! (docs/design-updater.md).
//!
//! The requests, all after the click: one `GET` on `latest.json`, the manifest
//! the release workflow publishes beside the installers, then one `GET` on the
//! installer it names, following GitHub's redirect to its download host. No
//! proxy, HTTPS only, no identifier beyond the plugin's `User-Agent`.
//!
//! Everything apart from `install_update` itself is pure and tested: the
//! error mapping, the version check and the progress throttle.

use crate::commands::{blocking, operation_lock, SandboxState};
use serde::Serialize;
use std::time::Duration;
use tauri::Emitter;
use tauri_plugin_updater::{Error as UpdaterError, UpdaterExt};

/// The event that carries download progress to the Settings screen.
pub const UPDATE_PROGRESS_EVENT: &str = "update-progress";

/// Stable codes crossing the IPC boundary: the wording lives in the front end
/// (`src/lib/updates.ts`), as for `update.rs`.
pub const NOT_INSTALLABLE: &str = "not-installable";
pub const NO_PACKAGE: &str = "no-package";
pub const CHANGED: &str = "changed";
pub const OFFLINE: &str = "offline";
pub const SIGNATURE: &str = "signature";
pub const INVALID_VERSION: &str = "invalid-version";
pub const FAILED: &str = "failed";

/// A connection that cannot even open is offline; a download that stops
/// sending is stalled. Neither may leave the progress bar frozen for ever.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const READ_TIMEOUT: Duration = Duration::from_secs(30);

/// Enough events for a smooth bar, few enough not to flood the IPC channel
/// with one message per network chunk.
const PROGRESS_STEP_BYTES: u64 = 256 * 1024;

/// What the progress bar receives. `total` is `None` when the server sends no
/// `Content-Length`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct UpdateProgress {
    pub downloaded: u64,
    pub total: Option<u64>,
}

/// Turns a plugin error into the code the user is shown. A manifest or an
/// entry that is missing means this release cannot be installed from the
/// application, and the release page is the way forward; any failed
/// signature check is reported as such, never retried.
pub fn error_code(err: &UpdaterError) -> &'static str {
    match err {
        UpdaterError::ReleaseNotFound
        | UpdaterError::TargetNotFound(_)
        | UpdaterError::TargetsNotFound(_)
        | UpdaterError::Serialization(_)
        | UpdaterError::Semver(_)
        | UpdaterError::InvalidUpdaterFormat => NO_PACKAGE,
        UpdaterError::Reqwest(_) | UpdaterError::Network(_) => OFFLINE,
        UpdaterError::Minisign(_)
        | UpdaterError::Base64(_)
        | UpdaterError::SignatureUtf8(_)
        | UpdaterError::SignedVersionMismatch { .. }
        | UpdaterError::MissingSignedVersion => SIGNATURE,
        _ => FAILED,
    }
}

/// The version the user confirmed, as the front end sends it back. Anything
/// that is not a plain semver version is refused before any request.
pub fn parse_expected(version: &str) -> Result<semver::Version, String> {
    if version.len() > 64 {
        return Err(INVALID_VERSION.to_string());
    }
    semver::Version::parse(version).map_err(|_| INVALID_VERSION.to_string())
}

/// Whether the manifest still announces what the user confirmed. A release
/// published between the check and the click is not installed unseen: the
/// user is asked to look again.
pub fn same_version(expected: &semver::Version, announced: &str) -> bool {
    semver::Version::parse(announced.strip_prefix('v').unwrap_or(announced))
        .is_ok_and(|announced| &announced == expected)
}

/// Whether this copy can replace itself: the NSIS or MSI installer put it
/// there (the bundler patches the kind into the executable it packs), and a
/// public key is configured. The portable executable and `tauri dev` are
/// neither; they keep the link to the release page.
pub fn installable(bundled: bool, pubkey: Option<&str>) -> bool {
    bundled && pubkey.is_some_and(|key| !key.trim().is_empty())
}

/// Whether to send a progress event now: every `PROGRESS_STEP_BYTES`, and
/// always for the last chunk.
pub fn should_report(last_reported: u64, downloaded: u64, total: Option<u64>) -> bool {
    downloaded.saturating_sub(last_reported) >= PROGRESS_STEP_BYTES
        || total.is_some_and(|total| downloaded >= total)
}

fn bundled() -> bool {
    use tauri::utils::{config::BundleType, platform::bundle_type};
    matches!(bundle_type(), Some(BundleType::Nsis | BundleType::Msi))
}

fn configured_pubkey(app: &tauri::AppHandle) -> Option<String> {
    app.config()
        .plugins
        .0
        .get("updater")?
        .get("pubkey")?
        .as_str()
        .map(str::to_owned)
}

/// Whether Settings offers the Install button at all.
#[tauri::command]
pub fn can_install_update(app: tauri::AppHandle) -> bool {
    installable(bundled(), configured_pubkey(&app).as_deref())
}

/// Downloads the update the user confirmed, verifies it and starts its
/// installer. On success the process exits here (the plugin calls
/// `std::process::exit` once the installer is launched) and the installer
/// restarts the application; this only ever returns an error code.
///
/// It holds the operation permit until then: it refuses to start while a
/// scan, a clean or a sandbox change is running, and none can start while the
/// installer is on its way.
#[tauri::command]
pub async fn install_update(
    app: tauri::AppHandle,
    state: tauri::State<'_, SandboxState>,
    version: String,
) -> Result<(), String> {
    let expected = parse_expected(&version)?;
    if !installable(bundled(), configured_pubkey(&app).as_deref()) {
        return Err(NOT_INSTALLABLE.to_string());
    }
    let state = state.inner().clone();
    blocking(move || {
        let _permit = operation_lock(&state)?;
        download_and_install(&app, &expected)
    })
    .await
}

fn download_and_install(app: &tauri::AppHandle, expected: &semver::Version) -> Result<(), String> {
    let code = |err: UpdaterError| error_code(&err).to_string();
    let updater = app
        .updater_builder()
        .no_proxy()
        .configure_client(|client| {
            client
                .https_only(true)
                .connect_timeout(CONNECT_TIMEOUT)
                .read_timeout(READ_TIMEOUT)
        })
        .build()
        .map_err(code)?;
    let update = tauri::async_runtime::block_on(updater.check())
        .map_err(code)?
        .ok_or_else(|| NO_PACKAGE.to_string())?;
    if !same_version(expected, &update.version) {
        return Err(CHANGED.to_string());
    }

    let mut downloaded = 0u64;
    let mut reported = 0u64;
    let bytes = tauri::async_runtime::block_on(update.download(
        |chunk, total| {
            downloaded += chunk as u64;
            if should_report(reported, downloaded, total) {
                reported = downloaded;
                let _ = app.emit(UPDATE_PROGRESS_EVENT, UpdateProgress { downloaded, total });
            }
        },
        || {},
    ))
    .map_err(code)?;

    // Verifies the bytes again, then launches the installer and exits.
    update.install(bytes).map_err(code)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_manifest_or_entry_points_to_the_release_page() {
        assert_eq!(error_code(&UpdaterError::ReleaseNotFound), NO_PACKAGE);
        assert_eq!(
            error_code(&UpdaterError::TargetsNotFound(
                vec!["windows-x86_64".into()]
            )),
            NO_PACKAGE
        );
        assert_eq!(
            error_code(&UpdaterError::TargetNotFound("windows-x86_64".into())),
            NO_PACKAGE
        );
        assert_eq!(error_code(&UpdaterError::InvalidUpdaterFormat), NO_PACKAGE);
    }

    #[test]
    fn a_failed_transfer_reads_as_offline() {
        assert_eq!(
            error_code(&UpdaterError::Network(
                "Download request failed with status: 503".into()
            )),
            OFFLINE
        );
    }

    #[test]
    fn every_signature_failure_is_reported_as_one() {
        assert_eq!(error_code(&UpdaterError::MissingSignedVersion), SIGNATURE);
        assert_eq!(
            error_code(&UpdaterError::SignedVersionMismatch {
                signed: "0.11.0".into(),
                announced: "0.12.0".into(),
            }),
            SIGNATURE
        );
        assert_eq!(
            error_code(&UpdaterError::SignatureUtf8("x".into())),
            SIGNATURE
        );
    }

    #[test]
    fn anything_else_is_a_plain_failure() {
        assert_eq!(
            error_code(&UpdaterError::Io(std::io::Error::other("disk full"))),
            FAILED
        );
        assert_eq!(error_code(&UpdaterError::EmptyEndpoints), FAILED);
    }

    #[test]
    fn only_a_plain_version_is_accepted_from_the_front_end() {
        assert_eq!(
            parse_expected("0.12.0").unwrap(),
            semver::Version::new(0, 12, 0)
        );
        let long = "9".repeat(65);
        for refused in ["", "v0.12.0", "0.12", "latest", "../0.12.0", long.as_str()] {
            assert_eq!(
                parse_expected(refused).unwrap_err(),
                INVALID_VERSION,
                "{refused}"
            );
        }
    }

    #[test]
    fn the_manifest_must_announce_what_the_user_confirmed() {
        let expected = semver::Version::new(0, 12, 0);
        assert!(same_version(&expected, "0.12.0"));
        assert!(same_version(&expected, "v0.12.0"));
        assert!(!same_version(&expected, "0.12.1"));
        assert!(!same_version(&expected, "0.12.0-rc.1"));
        assert!(!same_version(&expected, "garbage"));
    }

    #[test]
    fn only_an_installed_copy_with_a_key_can_update_itself() {
        assert!(installable(true, Some("dW50cnVzdGVkIGNvbW1lbnQ6")));
        assert!(!installable(false, Some("dW50cnVzdGVkIGNvbW1lbnQ6")));
        assert!(!installable(true, Some("  ")));
        assert!(!installable(true, None));
    }

    /// `install_update` drives the plugin's async API from the blocking pool,
    /// where it holds the operation permit: that must not panic with "Cannot
    /// start a runtime from within a runtime".
    #[test]
    fn async_work_can_be_driven_from_the_blocking_pool() {
        let value = tauri::async_runtime::block_on(blocking(|| {
            Ok(tauri::async_runtime::block_on(async {
                tauri::async_runtime::spawn(async { 7 }).await.unwrap()
            }))
        }))
        .unwrap();
        assert_eq!(value, 7);
    }

    #[test]
    fn progress_is_throttled_but_always_reaches_the_end() {
        assert!(!should_report(0, 1024, Some(10_000_000)));
        assert!(should_report(0, PROGRESS_STEP_BYTES, Some(10_000_000)));
        assert!(!should_report(
            PROGRESS_STEP_BYTES,
            PROGRESS_STEP_BYTES + 1,
            Some(10_000_000)
        ));
        assert!(should_report(9_999_000, 10_000_000, Some(10_000_000)));
        assert!(!should_report(0, 1024, None));
    }
}
