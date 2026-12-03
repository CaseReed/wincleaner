# WinCleaner

Windows cleaner: Tauri 2 + Rust in `src-tauri/`, React + TypeScript in `src/`.
Use the conversation's selected model and work directly. Delegation and Mission
Control require an explicit user request; this project currently disables
multi-agent tools in `.codex/config.toml`.

## Context by task

- For implementation constraints, read the relevant section of
  [docs/engineering.md](docs/engineering.md); [docs/design.md](docs/design.md)
  explains the original architecture.
- For cleaning rules, containment, exclusions, or sandbox changes, also use
  [docs/safety-harness.md](docs/safety-harness.md). The `wincleaner-rule` skill
  covers native rule changes and their fixtures.
- For Winapp2 conversion use [docs/design-winapp2.md](docs/design-winapp2.md);
  for updates use [docs/design-updater.md](docs/design-updater.md).
- For native UI checks use the relevant scenario in
  [docs/manual-verification.md](docs/manual-verification.md); for releases use
  [docs/releasing.md](docs/releasing.md) and [docs/code-signing.md](docs/code-signing.md).

## Essential boundaries

- IPC validates identifiers and indices into the last scan; it never accepts
  arbitrary filesystem paths. Cleaning re-scans and applies current exclusions.
- Preserve on-disk containment and reparse-point guards before walking/deleting.
  No elevation, registry cleaning, or deletion without the UI confirmation.
- Tests use disposable profiles, injected OS operations, and
  `HKCU\Software\wincleaner-test`, never the real profile, Recycle Bin, or Run keys.
- Keep the network-free webview policy and the opt-in Rust update check.
  [Engineering invariants](docs/engineering.md) specify the constraints in detail.

## Verification by change

Commands below run from the repository root in PowerShell. Choose the applicable
checks; documentation work does not require application builds. Once applicable
checks pass, repeat or broaden them only for a new change or unresolved concern.
A full suite satisfies the focused-test requirement for the tests it includes.

| Change | Verification |
| --- | --- |
| Documentation | Check changed text, local links, and diff. |
| Agent instructions, skills, or Codex config | Also validate skill metadata and inspect instruction/skill/config discovery with the installed Codex loader, without starting another agent. Report any loader limitation. |
| Frontend or build scripts | Run affected Vitest files with `npm test -- <test-file>`; use `npm test` for shared behavior. Run `npm run build` for TypeScript, styling, dependencies, or build changes. |
| Rust | Run affected tests with `cargo test --manifest-path src-tauri/Cargo.toml <filter> -- --test-threads=1` and `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`. |
| Rules, scan/clean, containment, exclusions, or sandbox | Run the full Rust suite: `cargo test --manifest-path src-tauri/Cargo.toml -- --test-threads=1`. It includes the safety harness. |
| Native packaging, Tauri config, or release | Run `npm run tauri build` and the relevant manual scenarios; releases follow the full checklist in `docs/releasing.md`. |

Rust tests must stay single-threaded because registry tests share one test key.
The local automated suites use fixtures and injected operations: run them and
fix failures caused by the requested change without asking at each step.
Real-profile manual scenarios and the real Recycle Bin benchmark remain opt-in;
see [engineering notes](docs/engineering.md#opt-in-benchmarks).

## Skills and plugins

Use applicable installed skills without duplicating their procedures here.
Prefer the available GitHub connector or CLI for repository operations, the
browser skill for Vite previews, and the computer-use skill for the native Tauri
window. Browser-only evidence does not establish native IPC or Windows behavior.
Use OpenAI Docs for Codex configuration questions. This application has no
OpenAI API integration; developing it does not require an API key or AI SDK.

Keep model, effort, plugin installations, credentials, and machine paths in user
settings unless a project-specific override is needed. Inherit the chosen model
and connected plugins; do not add duplicate MCP servers or install plugins just
to satisfy this document. User instructions take precedence over skill guidance.
