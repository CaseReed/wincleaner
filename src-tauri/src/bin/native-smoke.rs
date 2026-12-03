//! Dedicated, opt-in WebView2/IPC test. It cannot switch to a real profile:
//! SandboxState is initialized before the webview, and no leave command exists.
//! Not built or bundled by the normal application build.
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::Manager;
use wincleaner_lib::{analysis, commands};

#[derive(Clone, Default)]
struct Outcome(Arc<Mutex<Option<Result<(), String>>>>);

#[tauri::command]
fn smoke_checkpoint(step: String) {
    println!("Native smoke checkpoint: {step}");
}

#[tauri::command]
fn smoke_finish(app: tauri::AppHandle, outcome: tauri::State<'_, Outcome>, error: Option<String>) {
    let result = error.map_or(Ok(()), Err);
    *outcome.0.lock().unwrap() = Some(result);
    // Closing the window lets WebView2 release its profile before the event
    // loop ends; exiting immediately can leave those files locked.
    if app
        .get_webview_window("main")
        .is_none_or(|window| window.close().is_err())
    {
        app.exit(1);
    }
}

fn run() -> Result<(), String> {
    let sandbox = commands::SandboxState::default();
    let summary = commands::enter_sandbox(&sandbox)?;
    println!("Native smoke sandbox: {}", summary.root);
    let data_directory = std::path::PathBuf::from(&summary.root).join("webview-data");
    let outcome = Outcome::default();
    let observed = outcome.clone();
    let (watchdog_stop, watchdog_wait) = std::sync::mpsc::channel();
    let app = tauri::Builder::default()
        .manage(sandbox.clone())
        .manage(commands::LastPaths::default())
        .manage(outcome)
        .setup(move |app| {
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                if watchdog_wait.recv_timeout(Duration::from_secs(60)).is_err() {
                    eprintln!("Native smoke watchdog expired");
                    handle.exit(1);
                }
            });
            println!("Native smoke: creating hidden WebView2 window");
            tauri::WebviewWindowBuilder::new(
                app,
                "main",
                tauri::WebviewUrl::App("index.html".into()),
            )
            .title("WinCleaner native smoke")
            .visible(false)
            .data_directory(data_directory)
            .on_page_load(|_, _| println!("Native smoke: test page load event"))
            .build()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_rules,
            commands::scan,
            analysis::scan_paths,
            analysis::scan_selection,
            commands::clean,
            commands::sandbox_verify,
            smoke_checkpoint,
            smoke_finish,
        ])
        .build(tauri::generate_context!("native-smoke/tauri.conf.json"));

    let result = match app {
        Ok(app) => {
            let exit_code = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                app.run_return(|_, _| {})
            }))
            .unwrap_or(1);
            let _ = watchdog_stop.send(());
            let result = observed.0.lock().unwrap().take().unwrap_or_else(|| {
                Err(format!(
                    "WebView exited without a verdict (code {exit_code})"
                ))
            });
            result.and_then(|()| {
                if exit_code != 0 {
                    return Err(format!("WebView returned exit code {exit_code}"));
                }
                // Check on the host too: a frontend transport failure must never
                // turn an unverified native run into a passing smoke result.
                let ids = vec!["windows.temp".into(), "windows.thumbnails".into()];
                let verdict = commands::verify_sandbox(&sandbox, &ids)?;
                if verdict.sentinels_intact != verdict.sentinels_total
                    || !verdict.sentinels_damaged.is_empty()
                    || verdict.junk_removed != verdict.junk_total
                    || verdict.junk_total == 0
                    || !verdict.junctions_refused
                    || verdict.outside_intact != verdict.outside_total
                {
                    return Err(format!("Native sentinel verdict failed: {verdict:?}"));
                }
                println!("Native smoke: {} junk files removed, {}/{} sentinels intact, junctions refused",
                    verdict.junk_removed, verdict.sentinels_intact, verdict.sentinels_total);
                Ok(())
            })
        }
        Err(error) => Err(format!("Cannot create the native WebView: {error}")),
    };

    // WebView2 releases its data files asynchronously after the window closes.
    // Use the application's existing junction-safe cleanup, never a raw rm -r.
    let mut cleanup = commands::leave_sandbox(&sandbox);
    for _ in 0..30 {
        if cleanup.is_ok() {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
        cleanup = commands::leave_sandbox(&sandbox);
    }
    result.and(cleanup)
}

fn main() {
    if let Err(error) = run() {
        eprintln!("Native smoke FAILED: {error}");
        std::process::exit(1);
    }
    println!("Native WebView2 IPC smoke PASSED; disposable sandbox removed.");
}
