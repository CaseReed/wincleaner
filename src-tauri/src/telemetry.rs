//! Anonymous usage statistics: at most **one** `POST` to TelemetryDeck per
//! launch. On by default, announced by a card on first launch, and turned off
//! from that card or from Settings (docs/engineering.md, "Usage statistics").
//!
//! Everything that leaves the machine is built here, from values this module
//! reads or checks itself. The front end hands over three things only: a
//! random install identifier (refused unless it is a UUID), whether that
//! identifier is new, and the interface language (refused unless it is one
//! the app ships). No path, file name, rule, size, user or machine name ever
//! reaches this module, so none can be sent.
//!
//! The preference itself lives in the webview's `localStorage`, like the
//! update consent (`src/lib/telemetry.ts`): this side sends only when asked,
//! and never more than once per process.
//!
//! Everything except `http_post` is pure and the transport is injected: the
//! tests never open a socket.

use crate::update::{agent_config, FetchError};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicBool, Ordering};

/// The TelemetryDeck app that receives the signals. Not a secret: it names a
/// dashboard, and every TelemetryDeck client ships its own. Empty means this
/// build sends nothing at all (`ReportError::Disabled`).
pub const APP_ID: &str = "BFE48BB9-128D-4CA8-A99A-AACAAF363708";

/// TelemetryDeck's ingest API v2 for the project's namespace, the endpoint
/// its official SDKs post to (<https://docs.telemetrydeck.com/ingest/v2>).
/// The only other host this application contacts is GitHub, for updates.
pub const INGEST_URL: &str = "https://nom.telemetrydeck.com/v2/namespace/com.jtavernier/";

/// Sent on every launch the user has not opted out of: what the dashboard
/// counts as an active user.
pub const SESSION_STARTED: &str = "TelemetryDeck.Session.started";

/// Sent once per install identifier, beside `SESSION_STARTED`: what the
/// dashboard counts as a new user
/// (<https://docs.telemetrydeck.com/basics/acquisition/>).
pub const NEW_INSTALL: &str = "TelemetryDeck.Acquisition.newInstallDetected";

/// The interface languages the front end ships. Anything else is refused, so
/// the field cannot carry free text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Language {
    En,
    Fr,
}

impl Language {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "en" => Some(Self::En),
            "fr" => Some(Self::Fr),
            _ => None,
        }
    }

    fn code(self) -> &'static str {
        match self {
            Self::En => "en",
            Self::Fr => "fr",
        }
    }
}

/// How this copy was installed: which download people use, and how many
/// copies can update themselves.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Install {
    Nsis,
    Msi,
    /// A `portable.txt` next to the executable (`paths::is_portable`).
    Portable,
    /// An executable the bundler did not mark, without `portable.txt`: the
    /// portable download used as is, or a development build.
    Exe,
}

impl Install {
    fn code(self) -> &'static str {
        match self {
            Self::Nsis => "nsis",
            Self::Msi => "msi",
            Self::Portable => "portable",
            Self::Exe => "exe",
        }
    }

    fn current() -> Self {
        use tauri::utils::{config::BundleType, platform::bundle_type};
        if crate::paths::is_portable() {
            return Self::Portable;
        }
        match bundle_type() {
            Some(BundleType::Nsis) => Self::Nsis,
            Some(BundleType::Msi) => Self::Msi,
            _ => Self::Exe,
        }
    }
}

/// What a signal says about the run, and nothing more.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunContext {
    pub app_version: &'static str,
    /// `CurrentBuildNumber` (26100 on Windows 11 24H2), `None` if unreadable.
    pub windows_build: Option<u32>,
    pub install: Install,
    pub language: Language,
    /// Debug builds are marked as test data, which TelemetryDeck keeps out of
    /// the production dashboard.
    pub test_mode: bool,
}

impl RunContext {
    fn current(language: Language) -> Self {
        Self {
            app_version: env!("CARGO_PKG_VERSION"),
            windows_build: windows_build(),
            install: Install::current(),
            language,
            test_mode: cfg!(debug_assertions),
        }
    }
}

/// The build number Windows reports for itself. Read from the registry
/// rather than `GetVersionEx`, which answers 6.2 to an unmanifested caller.
fn windows_build() -> Option<u32> {
    use winreg::enums::{HKEY_LOCAL_MACHINE, KEY_READ};
    let key = winreg::RegKey::predef(HKEY_LOCAL_MACHINE)
        .open_subkey_with_flags(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion", KEY_READ)
        .ok()?;
    key.get_value::<String, _>("CurrentBuildNumber")
        .ok()?
        .trim()
        .parse()
        .ok()
}

/// A lowercase hyphenated UUID, as `crypto.randomUUID()` makes it. The only
/// shape accepted for the install identifier: anything else could be a name,
/// a path or a hardware serial.
pub fn is_install_id(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_digit() || (b'a'..=b'f').contains(&b),
        })
}

/// TelemetryDeck asks clients to hash the user identifier before sending it,
/// then salts and hashes it again on arrival. The identifier is already
/// random; hashing it means the value on the wire is not even the one stored
/// on the PC.
fn client_user(install_id: &str) -> String {
    Sha256::digest(install_id.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// The request body: one `SESSION_STARTED` signal, preceded by `NEW_INSTALL`
/// when the identifier was just created. Every field is listed here; the
/// test `a_signal_carries_exactly_the_documented_fields` pins the set.
pub fn signals(app_id: &str, install_id: &str, new_install: bool, run: &RunContext) -> Value {
    let mut fields = vec![
        ("TelemetryDeck.AppInfo.version", run.app_version.to_owned()),
        ("TelemetryDeck.Device.operatingSystem", "Windows".to_owned()),
        ("TelemetryDeck.Device.platform", "Windows".to_owned()),
        (
            "TelemetryDeck.Device.architecture",
            std::env::consts::ARCH.to_owned(),
        ),
        (
            "TelemetryDeck.RunContext.language",
            run.language.code().to_owned(),
        ),
        (
            "TelemetryDeck.RunContext.isDebug",
            run.test_mode.to_string(),
        ),
        ("WinCleaner.installType", run.install.code().to_owned()),
    ];
    if let Some(build) = run.windows_build {
        // Windows 11 still reports itself as 10.0; the build tells them apart.
        let release = if build >= 22000 { "11" } else { "10" };
        fields.push((
            "TelemetryDeck.Device.systemVersion",
            format!("10.0.{build}"),
        ));
        fields.push((
            "TelemetryDeck.Device.systemMajorVersion",
            release.to_owned(),
        ));
    }
    let payload: Map<String, Value> = fields
        .into_iter()
        .map(|(key, value)| (key.to_owned(), Value::String(value)))
        .collect();

    let user = client_user(install_id);
    let types: &[&str] = if new_install {
        &[NEW_INSTALL, SESSION_STARTED]
    } else {
        &[SESSION_STARTED]
    };
    Value::Array(
        types
            .iter()
            .map(|signal| {
                json!({
                    "appID": app_id,
                    "clientUser": user,
                    "type": signal,
                    "isTestMode": run.test_mode,
                    "payload": payload,
                })
            })
            .collect(),
    )
}

/// Why nothing was recorded. `code` is what crosses the IPC boundary; the
/// front end ignores every one of them, since a cleaner has no business
/// complaining about its own statistics.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReportError {
    /// No `APP_ID` in this build.
    Disabled,
    /// An argument the front end should never send.
    Invalid,
    /// This process has already sent, or tried to.
    AlreadySent,
    /// DNS, connection, TLS, timeout.
    Offline,
    /// TelemetryDeck answered something other than 200.
    Rejected(u16),
}

impl ReportError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Disabled => "disabled",
            Self::Invalid => "invalid",
            Self::AlreadySent => "already-sent",
            Self::Offline => "offline",
            Self::Rejected(_) => "rejected",
        }
    }
}

/// Whether this process has used its one request. Set before the request
/// leaves, so a second call racing the first cannot send twice, and never
/// cleared, so a failure is not retried until the next launch.
static SENT: AtomicBool = AtomicBool::new(false);

/// The whole decision, with the guard, the app ID and the transport injected.
pub fn report_with(
    sent: &AtomicBool,
    app_id: &str,
    install_id: &str,
    new_install: bool,
    run: impl FnOnce() -> RunContext,
    post: impl FnOnce(&str, &[u8]) -> Result<u16, FetchError>,
) -> Result<(), ReportError> {
    if app_id.is_empty() {
        return Err(ReportError::Disabled);
    }
    if !is_install_id(install_id) {
        return Err(ReportError::Invalid);
    }
    if sent.swap(true, Ordering::SeqCst) {
        return Err(ReportError::AlreadySent);
    }
    let body = signals(app_id, install_id, new_install, &run()).to_string();
    match post(INGEST_URL, body.as_bytes()) {
        Ok(200) => Ok(()),
        Ok(status) => Err(ReportError::Rejected(status)),
        Err(_) => Err(ReportError::Offline),
    }
}

/// The one place telemetry opens a socket, through the same locked-down
/// agent as the update check (`update::agent_config`: HTTPS only, no
/// redirect, no proxy, ten-second timeout). One header besides that agent's
/// `User-Agent`: the content type. The answer's body is not read.
pub fn http_post(url: &str, body: &[u8]) -> Result<u16, FetchError> {
    let agent = agent_config().new_agent();
    let response = agent
        .post(url)
        .header("Content-Type", "application/json; charset=utf-8")
        .send(body)
        .map_err(|e| FetchError::Unreachable(e.to_string()))?;
    Ok(response.status().as_u16())
}

/// Sends this launch's signal, once per process, off the main thread. The
/// front end calls it at startup when the user has not opted out, or when
/// the first-launch card is acknowledged; it never retries.
#[tauri::command]
pub async fn report_launch(
    install_id: String,
    new_install: bool,
    language: String,
) -> Result<(), String> {
    crate::commands::blocking(move || {
        let language = Language::parse(&language).ok_or(ReportError::Invalid.code())?;
        report_with(
            &SENT,
            APP_ID,
            &install_id,
            new_install,
            || RunContext::current(language),
            http_post,
        )
        .map_err(|e| e.code().to_string())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    const ID: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const APP: &str = "00000000-0000-0000-0000-000000000000";

    fn run() -> RunContext {
        RunContext {
            app_version: "1.2.3",
            windows_build: Some(26100),
            install: Install::Nsis,
            language: Language::Fr,
            test_mode: false,
        }
    }

    #[test]
    fn the_endpoint_is_telemetrydeck_over_https() {
        assert_eq!(
            INGEST_URL,
            "https://nom.telemetrydeck.com/v2/namespace/com.jtavernier/"
        );
    }

    /// The app ID is either absent (nothing is sent) or a TelemetryDeck app
    /// ID: an uppercase UUID, never a URL or a token pasted by mistake.
    #[test]
    fn the_app_id_is_empty_or_a_uuid() {
        assert!(APP_ID.is_empty() || is_install_id(&APP_ID.to_ascii_lowercase()));
    }

    #[test]
    fn only_a_lowercase_uuid_is_an_install_id() {
        assert!(is_install_id(ID));
        assert!(!is_install_id(&ID.to_ascii_uppercase()));
        assert!(!is_install_id(""));
        assert!(!is_install_id("0f8fad5bd9cb469fa16570867728950e"));
        assert!(!is_install_id(&format!("{ID}0")));
        assert!(!is_install_id("0f8fad5b-d9cb-469f-a165-70867728950g"));
        assert!(!is_install_id(r"C:\Users\julien\AppData\Local\Temp\x"));
    }

    #[test]
    fn only_the_shipped_languages_are_accepted() {
        assert_eq!(Language::parse("en"), Some(Language::En));
        assert_eq!(Language::parse("fr"), Some(Language::Fr));
        assert_eq!(Language::parse("de"), None);
        assert_eq!(Language::parse("en-US"), None);
        assert_eq!(Language::parse(""), None);
    }

    /// The privacy promise, pinned: adding a field means changing this test,
    /// the README and docs/engineering.md together.
    #[test]
    fn a_signal_carries_exactly_the_documented_fields() {
        let body = signals(APP, ID, false, &run());
        let signals = body.as_array().unwrap();
        assert_eq!(signals.len(), 1);
        let signal = signals[0].as_object().unwrap();
        let mut keys: Vec<&str> = signal.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            ["appID", "clientUser", "isTestMode", "payload", "type"]
        );
        assert_eq!(signal["appID"], APP);
        assert_eq!(signal["type"], SESSION_STARTED);
        assert_eq!(signal["isTestMode"], false);

        let payload = signal["payload"].as_object().unwrap();
        let expected = [
            ("TelemetryDeck.AppInfo.version", "1.2.3"),
            ("TelemetryDeck.Device.architecture", std::env::consts::ARCH),
            ("TelemetryDeck.Device.operatingSystem", "Windows"),
            ("TelemetryDeck.Device.platform", "Windows"),
            ("TelemetryDeck.Device.systemMajorVersion", "11"),
            ("TelemetryDeck.Device.systemVersion", "10.0.26100"),
            ("TelemetryDeck.RunContext.isDebug", "false"),
            ("TelemetryDeck.RunContext.language", "fr"),
            ("WinCleaner.installType", "nsis"),
        ];
        assert_eq!(payload.len(), expected.len());
        for (key, value) in expected {
            assert_eq!(payload[key], value, "{key}");
        }
    }

    #[test]
    fn the_install_id_is_sent_hashed_never_as_stored() {
        let body = signals(APP, ID, false, &run()).to_string();
        assert!(!body.contains(ID));
        let user = &signals(APP, ID, false, &run())[0]["clientUser"];
        // SHA-256 of the identifier, lowercase hex.
        assert_eq!(user.as_str().unwrap().len(), 64);
        assert_eq!(user, &Value::String(client_user(ID)));
        assert_ne!(
            client_user(ID),
            client_user("1f8fad5b-d9cb-469f-a165-70867728950e")
        );
    }

    #[test]
    fn a_new_install_is_announced_once_beside_the_session() {
        let body = signals(APP, ID, true, &run());
        let types: Vec<&str> = body
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["type"].as_str().unwrap())
            .collect();
        assert_eq!(types, [NEW_INSTALL, SESSION_STARTED]);
        assert_eq!(body[0]["clientUser"], body[1]["clientUser"]);
        assert_eq!(body[0]["payload"], body[1]["payload"]);
    }

    #[test]
    fn windows_10_and_an_unreadable_build_are_told_apart() {
        let ten = RunContext {
            windows_build: Some(19045),
            ..run()
        };
        let payload = &signals(APP, ID, false, &ten)[0]["payload"];
        assert_eq!(payload["TelemetryDeck.Device.systemMajorVersion"], "10");
        assert_eq!(payload["TelemetryDeck.Device.systemVersion"], "10.0.19045");

        let unknown = RunContext {
            windows_build: None,
            ..run()
        };
        let payload = signals(APP, ID, false, &unknown)[0]["payload"].clone();
        assert!(payload.get("TelemetryDeck.Device.systemVersion").is_none());
        assert!(payload
            .get("TelemetryDeck.Device.systemMajorVersion")
            .is_none());
    }

    #[test]
    fn a_debug_build_is_test_data() {
        let debug = RunContext {
            test_mode: true,
            ..run()
        };
        let body = signals(APP, ID, false, &debug);
        assert_eq!(body[0]["isTestMode"], true);
        assert_eq!(
            body[0]["payload"]["TelemetryDeck.RunContext.isDebug"],
            "true"
        );
    }

    #[test]
    fn every_install_type_has_its_code() {
        for (install, code) in [
            (Install::Nsis, "nsis"),
            (Install::Msi, "msi"),
            (Install::Portable, "portable"),
            (Install::Exe, "exe"),
        ] {
            let ctx = RunContext { install, ..run() };
            assert_eq!(
                signals(APP, ID, false, &ctx)[0]["payload"]["WinCleaner.installType"],
                code
            );
        }
    }

    #[test]
    fn one_post_to_the_ingest_endpoint_then_nothing_for_the_rest_of_the_run() {
        let sent = AtomicBool::new(false);
        let calls = Cell::new(0);
        let post = |url: &str, body: &[u8]| {
            calls.set(calls.get() + 1);
            assert_eq!(url, INGEST_URL);
            let json: Value = serde_json::from_slice(body).unwrap();
            assert_eq!(json[0]["type"], SESSION_STARTED);
            Ok(200)
        };
        assert_eq!(report_with(&sent, APP, ID, false, run, post), Ok(()));
        assert_eq!(
            report_with(
                &sent,
                APP,
                ID,
                false,
                run,
                |_: &str, _: &[u8]| -> Result<u16, FetchError> {
                    panic!("a second request in the same run")
                }
            ),
            Err(ReportError::AlreadySent)
        );
        assert_eq!(calls.get(), 1);
    }

    #[test]
    fn a_failure_is_not_retried_in_the_same_run() {
        let sent = AtomicBool::new(false);
        let offline = |_: &str, _: &[u8]| Err(FetchError::Unreachable("dns".into()));
        assert_eq!(
            report_with(&sent, APP, ID, false, run, offline),
            Err(ReportError::Offline)
        );
        assert_eq!(
            report_with(&sent, APP, ID, false, run, |_: &str, _: &[u8]| Ok(200)),
            Err(ReportError::AlreadySent)
        );
    }

    #[test]
    fn an_answer_other_than_200_is_a_rejection() {
        let sent = AtomicBool::new(false);
        assert_eq!(
            report_with(&sent, APP, ID, false, run, |_: &str, _: &[u8]| Ok(422)),
            Err(ReportError::Rejected(422))
        );
    }

    #[test]
    fn no_app_id_or_a_bad_identifier_sends_nothing_and_keeps_the_turn() {
        let sent = AtomicBool::new(false);
        let never = |_: &str, _: &[u8]| -> Result<u16, FetchError> { panic!("network") };
        assert_eq!(
            report_with(&sent, "", ID, false, run, never),
            Err(ReportError::Disabled)
        );
        assert_eq!(
            report_with(&sent, APP, "not-an-id", false, run, never),
            Err(ReportError::Invalid)
        );
        assert!(!sent.load(Ordering::SeqCst));
    }

    #[test]
    fn every_error_has_a_stable_code() {
        assert_eq!(ReportError::Disabled.code(), "disabled");
        assert_eq!(ReportError::Invalid.code(), "invalid");
        assert_eq!(ReportError::AlreadySent.code(), "already-sent");
        assert_eq!(ReportError::Offline.code(), "offline");
        assert_eq!(ReportError::Rejected(500).code(), "rejected");
    }
}
