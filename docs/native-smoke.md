# Automated native smoke test

Run `npm run test:native` on Windows with the project's Rust/Node dependencies
and the WebView2 runtime installed. CI and the release workflow run the same
command. It builds a dedicated debug executable and opens a hidden native Tauri
window; it does not need a Vite server, signing credentials, administrator rights,
or a real user cleanup.

The test uses the production `list_rules`, `scan`, `scan_paths`,
`scan_selection`, `clean`, and `sandbox_verify` command handlers over actual
WebView2 IPC. It checks bounded path pages, stable indices, duplicate selection
accounting, stale snapshot refusal, scan/clean progress events, and separate
permanent/removal-to-trash figures. It cleans synthetic temporary files into the
sandbox's simulated bin, then permanently removes synthetic thumbnail files.
The webview and the Rust host both verify the fixture's preserved-data
sentinels and junction baits afterwards.

`src-tauri/src/bin/native-smoke.rs` requires the `native-smoke` Cargo feature.
Its static test page and separate config live in `scripts/native-smoke/` and
`src-tauri/native-smoke/`. Normal builds do not compile this binary or embed
that page. The executable creates its sandbox before constructing a webview
and never registers `sandbox_leave`, profile-switching, startup, Explorer, or
network commands. WebView data also stays within the disposable sandbox. The
self-running test page may confirm its own synthetic cleanup; the shipping
application still requires the user's UI confirmation for deletion.

The native watchdog stops the test after 60 seconds. After the webview closes,
the executable uses the existing junction-safe sandbox removal, briefly retrying
while WebView2 releases its data files. The runner has a 90-second fallback and
terminates only the child process it created. If that fallback is needed, the
printed sandbox path may remain for the application's existing orphan sweep.
The harness neither sweeps other sandboxes nor touches the real Recycle Bin,
real profile stores, or Run keys.

This proves native transport and synthetic Windows filesystem behavior. It
does not exercise the product's React controls, installer, Explorer integration,
real shell trash operation, or actual user-profile conditions. Keep the relevant
[manual verification scenarios](manual-verification.md) for those checks.
