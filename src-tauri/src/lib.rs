pub mod analysis;
pub mod cancellation;
pub mod clean;
pub mod cli;
pub mod commands;
pub mod exclusions;
pub mod paths;
pub mod recycle_cache;
pub mod rules;
pub mod sandbox;
pub mod scan;
pub mod space;
pub mod space_commands;
pub mod startup;
pub mod update;
pub mod winapp2;

/// Text shown when the embedded rules refuse to load. In release,
/// `windows_subsystem = "windows"` means standard error is visible nowhere, so
/// the message has to go through a dialog box.
pub fn startup_error_message(err: &rules::RuleError) -> String {
    format!(
        "WinCleaner cannot start.\n\n\
         The embedded rules file (rules.toml) is invalid:\n{err}\n\n\
         No file has been touched. The application will now close."
    )
}

/// Shows the startup failure message. In release the binary has no console:
/// without a dialog box, the application would close silently.
fn show_startup_error(message: &str) {
    use windows::core::PCWSTR;
    use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};

    let text: Vec<u16> = message.encode_utf16().chain(std::iter::once(0)).collect();
    let title: Vec<u16> = "WinCleaner"
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        MessageBoxW(
            None,
            PCWSTR(text.as_ptr()),
            PCWSTR(title.as_ptr()),
            MB_OK | MB_ICONERROR,
        );
    }
}

/// Whether the webview may navigate to `url`: the bundled front end, served on
/// Windows from `http://tauri.localhost`, and `dev_url` when Tauri itself loads
/// the dev server. The CSP governs what a page fetches, not where the window
/// goes: without this check, a compromised front end could carry data away in
/// a top-level navigation, or swap the window for a remote page dressed as
/// WinCleaner. `about:`, `data:`, `file:` and every other origin are refused.
pub fn navigation_allowed(url: &tauri::Url, dev_url: Option<&tauri::Url>) -> bool {
    let app =
        url.scheme() == "http" && url.host_str() == Some("tauri.localhost") && url.port().is_none();
    app || dev_url.is_some_and(|dev| dev.origin() == url.origin())
}

/// `navigation_allowed` on every navigation of every webview. A plugin hook
/// rather than a per-window handler: it also covers the window created from
/// `tauri.conf.json`, which no builder of ours ever sees. `devUrl` counts only
/// where Tauri loads it (`tauri::is_dev`, the build without the
/// `custom-protocol` feature); a bundled release never trusts localhost.
pub fn navigation_policy<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("navigation-policy")
        .on_navigation(|webview, url| {
            use tauri::Manager;
            let dev_url = if tauri::is_dev() {
                webview.config().build.dev_url.as_ref()
            } else {
                None
            };
            navigation_allowed(url, dev_url)
        })
        .build()
}

/// How long the window close waits for the sandbox to be removed. Long enough
/// for a few hundred small files under `%TEMP%`, short enough that a user who
/// clicks the cross does not think the application has hung: past it, the
/// close goes through and the leftover is the next start's problem.
const CLOSE_LEAVE_BUDGET: std::time::Duration = std::time::Duration::from_millis(1_500);

/// Best-effort removal of the active sandbox when the window closes.
///
/// **Guaranteed**: the application never *chooses* to leave a sandbox behind.
/// A close with a sandbox open attempts the same `leave_sandbox` the Settings
/// button calls, with the same junction-safe removal.
///
/// **Not guaranteed**: that it succeeds. The removal may exceed the budget
/// above (a slow volume, a file still open under the root), the process may be
/// killed outright, or it may crash — none of which reaches this function at
/// all. That is why the startup sweep in `run` exists and is the real safety
/// net: this only spares the user one restart's worth of leftover.
///
/// The work runs on its own thread with a bounded wait rather than inline: a
/// `remove_dir_all` that blocks would freeze the window on the way out, which
/// is exactly the impression a cleaner cannot afford to give.
fn leave_on_close(window: &tauri::Window) {
    use tauri::Manager;

    // `CloseRequested` is followed by `Destroyed`; one attempt is enough, and
    // a second would spend the budget again for nothing.
    static ATTEMPTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if ATTEMPTED.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }

    let state = window.state::<commands::SandboxState>().inner().clone();
    if commands::sandbox_status_of(&state).is_none() {
        return;
    }
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(commands::leave_sandbox(&state));
    });
    match rx.recv_timeout(CLOSE_LEAVE_BUDGET) {
        Ok(Ok(())) => {}
        Ok(Err(err)) => eprintln!("sandbox not removed on close: {err}"),
        Err(_) => eprintln!(
            "sandbox removal did not finish within {} ms; the next start will sweep it",
            CLOSE_LEAVE_BUDGET.as_millis()
        ),
    }
}

/// Event the window receives when its close was refused because a Clean is
/// deleting. The front end says why and points at Cancel.
pub const CLOSE_BLOCKED_EVENT: &str = "close-blocked";

/// Keeps the window open while a Clean runs, and tells the front end why.
/// Closing it would end the process between two files: nothing unsafe, since
/// each file is either gone or intact, but the report of what was already
/// removed would vanish, and a trash batch would stop half done. The Clean
/// screen offers Cancel, which ends the run at the next file; the close then
/// goes through. Hiding the window and exiting once the Clean ends was the
/// alternative, rejected: a cleaner that keeps deleting after it seems closed
/// is the impression this one cannot give.
fn refuse_close_while_cleaning(window: &tauri::Window) -> bool {
    use tauri::{Emitter, Manager};

    if !commands::is_cleaning(&window.state::<commands::SandboxState>()) {
        return false;
    }
    let _ = window.emit(CLOSE_BLOCKED_EVENT, ());
    true
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Blocking load: an invalid rules.toml forbids startup.
    if let Err(err) = rules::embedded_rules() {
        let message = startup_error_message(&err);
        eprintln!("{message}");
        show_startup_error(&message);
        std::process::exit(1);
    }

    // Parsing the embedded Winapp2 base and probing the registry costs about a
    // second. Started here, off the main thread, so the window opens at once
    // and the first `list_rules` finds the catalogue already built.
    tauri::async_runtime::spawn_blocking(|| {
        if let Err(err) = commands::catalogue() {
            // Not fatal: the native rules alone still make a usable
            // application, and `list_rules` will report this same error.
            eprintln!("catalogue: {err}");
        }
    });

    // The safety net for a sandbox whose process died before `leave`: a crash,
    // a kill, a close the window event below could not finish. Off the main
    // thread — it reads and deletes a few hundred files — and after the
    // catalogue, which is what the first screen waits on.
    tauri::async_runtime::spawn_blocking(|| {
        let removed = commands::sweep_orphans();
        if removed > 0 {
            let plural = if removed == 1 { "y" } else { "ies" };
            eprintln!("swept {removed} orphaned sandbox director{plural} from %TEMP%");
        }
    });

    tauri::Builder::default()
        // First, as the plugin requires. A second launch in this session
        // focuses this window instead of opening another. A copy started from
        // another session, or another build, is not stopped here: the
        // operation permit's lock file (`SandboxState::with_user_lock`) is
        // what refuses its Clean during this one's. The command line is
        // answered before this builder and is not affected.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            use tauri::Manager;
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(navigation_policy())
        // Empty until the user asks for a sandbox in Settings: the engine runs
        // against the real profile, as it always has. Without a config
        // directory (no %APPDATA%) the permit stays in-process.
        .manage(match paths::config_dir() {
            Ok(dir) => commands::SandboxState::with_user_lock(&dir),
            Err(_) => commands::SandboxState::default(),
        })
        // Paths of the last analysis, per rule: what lets `add_exclusion` take
        // an index instead of a path.
        .manage(commands::LastPaths::default())
        // Paths of the last Space measurement, ranked: what lets
        // `space_reveal` take a row index instead of a path.
        .manage(commands::LastSpace::default())
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                if refuse_close_while_cleaning(window) {
                    api.prevent_close();
                    return;
                }
                leave_on_close(window);
            }
            tauri::WindowEvent::Destroyed => leave_on_close(window),
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            commands::app_mode,
            commands::list_rules,
            commands::rules_summary,
            commands::scan,
            analysis::scan_paths,
            analysis::scan_selection,
            cancellation::cancel_operation,
            commands::clean,
            commands::running_browsers,
            commands::quit_browser,
            commands::list_startup,
            commands::set_startup_enabled,
            commands::check_for_updates,
            commands::add_exclusion,
            commands::list_exclusions,
            commands::remove_exclusion,
            commands::sandbox_enter,
            commands::sandbox_leave,
            commands::sandbox_status,
            commands::sandbox_verify,
            commands::sandbox_orphans,
            commands::sandbox_remove_orphans,
            space_commands::space_scan,
            space_commands::space_reveal,
            space_commands::space_explore,
        ])
        .run(tauri::generate_context!())
        .expect("error while launching WinCleaner");
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rules::RuleError;

    #[test]
    fn the_startup_gate_message_carries_the_error() {
        let msg = startup_error_message(&RuleError::UnknownVar("WINDIR".to_string()));
        assert!(msg.starts_with("WinCleaner cannot start"));
        assert!(msg.contains("rules.toml"));
        assert!(msg.contains("%WINDIR%"));
    }

    #[test]
    fn the_webview_navigates_only_to_the_app_and_the_dev_server() {
        let url = |s: &str| tauri::Url::parse(s).unwrap();
        for allowed in [
            "http://tauri.localhost/",
            "http://tauri.localhost/index.html#/space",
            "http://tauri.localhost:80/assets/x.js",
        ] {
            assert!(navigation_allowed(&url(allowed), None), "{allowed}");
        }
        for refused in [
            "https://tauri.localhost/",
            "http://tauri.localhost:8080/",
            "http://evil.tauri.localhost/",
            "http://tauri.localhost.example.com/",
            "https://example.com/?data=leak",
            "http://localhost:1420/",
            "about:blank",
            "data:text/html,<p>x</p>",
            "file:///C:/Windows/win.ini",
            "tauri://localhost/",
        ] {
            assert!(!navigation_allowed(&url(refused), None), "{refused}");
        }
        let dev = url("http://localhost:1420");
        assert!(navigation_allowed(
            &url("http://localhost:1420/"),
            Some(&dev)
        ));
        assert!(!navigation_allowed(
            &url("http://localhost:1421/"),
            Some(&dev)
        ));
        assert!(!navigation_allowed(
            &url("https://localhost:1420/"),
            Some(&dev)
        ));
    }
}
